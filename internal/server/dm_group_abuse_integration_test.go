//go:build integration

package server

import (
	"context"
	"net/http"
	"testing"

	"github.com/google/uuid"
	chatdm "github.com/mnema-xyz/talk/internal/chat/dm"
	"github.com/mnema-xyz/talk/internal/chat/messages"
)

// One account of the starter answering lifts the cap on unanswered messages
// for the whole group, so a group has a rate bound on top of it while members
// the sender brought in have not written (R11-17).
func TestAnAccompliceAnsweringDoesNotLetTheStarterSpamTheOthers(t *testing.T) {
	f := newDMFixture(t, false)
	dm := f.alice.mustDM(t, f.bob, f.carol, f.dave)
	wantStatus(t, "accomplice answers", f.bob.dmPost(dm.ID, "hi"), http.StatusCreated)
	for i := 0; i < messages.MaxUnheardGroupMessagesPerHour; i++ {
		if res := f.alice.dmPost(dm.ID, "spam"); res.status != http.StatusCreated {
			t.Fatalf("message %d: %d %s", i, res.status, res.body)
		}
	}
	wantStatus(t, "starter over the hourly bound", f.alice.dmPost(dm.ID, "spam"), http.StatusTooManyRequests)
	// The bound is the sender's: others keep writing, and it lifts once the
	// members who were added have written.
	wantStatus(t, "bob writes on", f.bob.dmPost(dm.ID, "still here"), http.StatusCreated)
	wantStatus(t, "carol answers", f.carol.dmPost(dm.ID, "hello"), http.StatusCreated)
	wantStatus(t, "dave still silent", f.alice.dmPost(dm.ID, "spam"), http.StatusTooManyRequests)
	wantStatus(t, "dave answers", f.dave.dmPost(dm.ID, "hello"), http.StatusCreated)
	wantStatus(t, "everybody has written", f.alice.dmPost(dm.ID, "spam"), http.StatusCreated)
}

func TestAddingMembersToAGroupHasADailyBudget(t *testing.T) {
	f := newDMFixture(t, false)
	dm := f.alice.mustDM(t, f.bob, f.carol)
	members := "/api/dms/" + dm.ID.String() + "/members"
	// Alice has brought in as many people today as the budget allows (into
	// another group, so only the budget can refuse the add below).
	other := f.alice.mustDM(t, f.bob, f.dave)
	if _, err := f.a.db.Exec(context.Background(), `
		WITH extra AS (
		    INSERT INTO users (username, display_name, password_hash)
		    SELECT 'filler' || n, 'Filler ' || n, 'x' FROM generate_series(1, $2::int) n RETURNING id)
		INSERT INTO dm_members (channel_id, user_id, added_by) SELECT $1, id, $3 FROM extra`,
		other.ID, chatdm.MaxDMAddsPerDay, f.alice.user.ID); err != nil {
		t.Fatal(err)
	}
	wantStatus(t, "adding over the daily budget", f.alice.post(members, map[string]any{"user_id": f.dave.user.ID}), http.StatusTooManyRequests)
	// Somebody else's budget is their own.
	wantStatus(t, "bob adds", f.bob.post(members, map[string]any{"user_id": f.dave.user.ID}), http.StatusOK)
}

// Deleting messages does not give the hourly bound back (R11-17).
func TestDeletingGroupMessagesDoesNotResetTheHourlyBound(t *testing.T) {
	f := newDMFixture(t, false)
	dm := f.alice.mustDM(t, f.bob, f.carol)
	wantStatus(t, "accomplice answers", f.bob.dmPost(dm.ID, "hi"), http.StatusCreated)
	for i := 0; i < messages.MaxUnheardGroupMessagesPerHour; i++ {
		res := f.alice.dmPost(dm.ID, "spam")
		if res.status != http.StatusCreated {
			t.Fatalf("message %d: %d %s", i, res.status, res.body)
		}
		var m struct {
			ID uuid.UUID `json:"id"`
		}
		res.decode(t, &m)
		wantStatus(t, "delete", f.alice.delete("/api/channels/"+dm.ID.String()+"/messages/"+m.ID.String()), http.StatusNoContent)
	}
	wantStatus(t, "over the bound after deleting", f.alice.dmPost(dm.ID, "spam"), http.StatusTooManyRequests)
}

// An accomplice who adds the victims is bound the same as the starter: the
// bound does not depend on who brought the silent member in (R11-17).
func TestAnAccompliceAddingTheVictimsDoesNotFreeTheStarter(t *testing.T) {
	f := newDMFixture(t, false)
	dm := f.alice.mustDM(t, f.bob, f.carol)
	wantStatus(t, "bob writes", f.bob.dmPost(dm.ID, "hi"), http.StatusCreated)
	wantStatus(t, "carol writes", f.carol.dmPost(dm.ID, "hi"), http.StatusCreated)
	wantStatus(t, "bob adds dave", f.bob.post("/api/dms/"+dm.ID.String()+"/members", map[string]any{"user_id": f.dave.user.ID}), http.StatusOK)
	for i := 0; i < messages.MaxUnheardGroupMessagesPerHour; i++ {
		wantStatus(t, "starter writes", f.alice.dmPost(dm.ID, "spam"), http.StatusCreated)
	}
	wantStatus(t, "starter over the bound", f.alice.dmPost(dm.ID, "spam"), http.StatusTooManyRequests)
}
