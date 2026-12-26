//go:build integration

package server

import (
	"context"
	"net/http"
	"sync"
	"testing"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	chatdm "github.com/mnema-xyz/talk/v4/internal/chat/dm"
	"github.com/mnema-xyz/talk/v4/internal/chat/messages"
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

// A send the unanswered-message cap refuses does not use up one of the hourly
// messages (the hit is given back when nothing is stored).
func TestRefusedGroupSendsDoNotUseUpTheHourlyBound(t *testing.T) {
	f := newDMFixture(t, false)
	dm := f.alice.mustDM(t, f.bob, f.carol)
	for i := 0; i < core.MaxUnansweredDMMessages; i++ {
		wantStatus(t, "within the unanswered cap", f.alice.dmPost(dm.ID, "hi"), http.StatusCreated)
	}
	for i := 0; i < messages.MaxUnheardGroupMessagesPerHour+5; i++ {
		wantStatus(t, "over the unanswered cap", f.alice.dmPost(dm.ID, "more"), http.StatusTooManyRequests)
	}
	wantStatus(t, "bob answers", f.bob.dmPost(dm.ID, "hello"), http.StatusCreated)
	// Carol is still silent, so the hourly bound applies: the refused sends
	// above must not have used it up.
	for i := core.MaxUnansweredDMMessages; i < messages.MaxUnheardGroupMessagesPerHour; i++ {
		if res := f.alice.dmPost(dm.ID, "spam"); res.status != http.StatusCreated {
			t.Fatalf("message %d: %d %s", i, res.status, res.body)
		}
	}
	wantStatus(t, "now over the bound", f.alice.dmPost(dm.ID, "spam"), http.StatusTooManyRequests)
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

// fillAdds records n members alice brought into dm today, so that only the
// daily add budget can refuse her next additions.
func (f *dmFixture) fillAdds(t *testing.T, dm uuid.UUID, n int) {
	t.Helper()
	if _, err := f.a.db.Exec(context.Background(), `
		WITH extra AS (
		    INSERT INTO users (username, display_name, password_hash)
		    SELECT 'fill' || n, 'Fill ' || n, 'x' FROM generate_series(1, $2::int) n RETURNING id)
		INSERT INTO dm_members (channel_id, user_id, added_by) SELECT $1, id, $3 FROM extra`,
		dm, n, f.alice.user.ID); err != nil {
		t.Fatal(err)
	}
}

// Starting a group brings its members in, so it spends the same daily add
// budget as adding them one by one (R11-17).
func TestStartingAGroupSpendsTheDailyAddBudget(t *testing.T) {
	f := newDMFixture(t, false)
	other := f.alice.mustDM(t, f.bob, f.dave)
	f.fillAdds(t, other.ID, chatdm.MaxDMAddsPerDay-1)
	res := f.alice.post("/api/dms", map[string]any{"user_ids": []uuid.UUID{f.bob.user.ID, f.carol.user.ID}})
	wantStatus(t, "group start over the daily add budget", res, http.StatusTooManyRequests)
}

// Two adds of one member into different groups at once cannot both pass the
// last place of the budget: the adder's row is locked before it is counted.
func TestConcurrentAddsCannotPassTheDailyBudgetTogether(t *testing.T) {
	f := newDMFixture(t, false)
	// Bob creates g1 and g2 so alice keeps her per-minute DM start budget
	// (NewDMsPerMinute = 3) for the two concurrent adds below, and the filler
	// members go into a separate group so neither g1 nor g2 hits MaxDMMembers.
	g1 := f.bob.mustDM(t, f.alice, f.carol)
	g2 := f.bob.mustDM(t, f.alice, f.dave)
	other := f.alice.mustDM(t, f.bob, f.carol, f.dave)
	f.fillAdds(t, other.ID, chatdm.MaxDMAddsPerDay-4) // other's 3 members count 3 more, leaving one place
	var wg sync.WaitGroup
	statuses := make([]int, 2)
	for i, add := range []struct {
		dm   uuid.UUID
		user uuid.UUID
	}{{g1.ID, f.dave.user.ID}, {g2.ID, f.carol.user.ID}} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			statuses[i] = f.alice.post("/api/dms/"+add.dm.String()+"/members", map[string]any{"user_id": add.user}).status
		}()
	}
	wg.Wait()
	ok, limited := 0, 0
	for _, st := range statuses {
		switch st {
		case http.StatusOK:
			ok++
		case http.StatusTooManyRequests:
			limited++
		}
	}
	if ok != 1 || limited != 1 {
		t.Fatalf("expected one 200 and one 429 for the last place of the budget, got statuses %v", statuses)
	}
}

// A member who added nobody is not throttled by somebody else's silent member
// (R11-17).
func TestAMemberWhoAddedNobodyIsNotBoundedBySilentMembers(t *testing.T) {
	f := newDMFixture(t, false)
	dm := f.alice.mustDM(t, f.bob, f.carol, f.dave)
	wantStatus(t, "bob writes", f.bob.dmPost(dm.ID, "hi"), http.StatusCreated)
	for i := 0; i < messages.MaxUnheardGroupMessagesPerHour+5; i++ {
		wantStatus(t, "carol is not responsible for dave", f.carol.dmPost(dm.ID, "hello"), http.StatusCreated)
	}
	wantStatus(t, "alice added the silent members", f.alice.dmPost(dm.ID, "x"), http.StatusCreated)
}

// An adder chain that never ends (or is longer than the limit) fails safe: the
// creator, its root, is bound.
func TestAnEndlessAdderChainBindsTheCreator(t *testing.T) {
	f := newDMFixture(t, false)
	dm := f.alice.mustDM(t, f.bob, f.carol)
	wantStatus(t, "bob writes", f.bob.dmPost(dm.ID, "hi"), http.StatusCreated)
	wantStatus(t, "carol writes", f.carol.dmPost(dm.ID, "hi"), http.StatusCreated)
	ctx := context.Background()
	var x, y uuid.UUID
	for _, p := range []*uuid.UUID{&x, &y} {
		if err := f.a.db.QueryRow(ctx, `INSERT INTO users (username, display_name, password_hash) VALUES ('loop' || left(replace(gen_random_uuid()::text, '-', ''), 16), 'Loop', 'x') RETURNING id`).Scan(p); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := f.a.db.Exec(ctx, `
		INSERT INTO dm_members (channel_id, user_id, added_by) VALUES ($1, $2, $3), ($1, $3, $2)`, dm.ID, x, y); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < messages.MaxUnheardGroupMessagesPerHour; i++ {
		wantStatus(t, "creator writes", f.alice.dmPost(dm.ID, "x"), http.StatusCreated)
	}
	wantStatus(t, "creator over the bound", f.alice.dmPost(dm.ID, "x"), http.StatusTooManyRequests)
	for i := 0; i < messages.MaxUnheardGroupMessagesPerHour+1; i++ {
		wantStatus(t, "bob is not the root", f.bob.dmPost(dm.ID, "x"), http.StatusCreated)
	}
}

// A linear adder chain longer than maxAdderChain (16) also fails safe and
// binds the creator, its root, without throttling unrelated members.
func TestAChainDeeperThanSixteenBindsTheCreator(t *testing.T) {
	f := newDMFixture(t, false)
	dm := f.alice.mustDM(t, f.bob, f.carol)
	wantStatus(t, "bob writes", f.bob.dmPost(dm.ID, "hi"), http.StatusCreated)
	wantStatus(t, "carol writes", f.carol.dmPost(dm.ID, "hi"), http.StatusCreated)
	ctx := context.Background()
	var prev uuid.UUID
	for i := 0; i < 18; i++ {
		var u uuid.UUID
		if err := f.a.db.QueryRow(ctx, `INSERT INTO users (username, display_name, password_hash) VALUES ('ch' || left(replace(gen_random_uuid()::text, '-', ''), 16), 'Chain', 'x') RETURNING id`).Scan(&u); err != nil {
			t.Fatal(err)
		}
		var addedBy any
		if i > 0 {
			addedBy = prev
		}
		if _, err := f.a.db.Exec(ctx, `INSERT INTO dm_members (channel_id, user_id, added_by) VALUES ($1, $2, $3)`, dm.ID, u, addedBy); err != nil {
			t.Fatal(err)
		}
		prev = u
	}
	for i := 0; i < messages.MaxUnheardGroupMessagesPerHour; i++ {
		wantStatus(t, "creator writes", f.alice.dmPost(dm.ID, "x"), http.StatusCreated)
	}
	wantStatus(t, "creator over the bound", f.alice.dmPost(dm.ID, "x"), http.StatusTooManyRequests)
	for i := 0; i < messages.MaxUnheardGroupMessagesPerHour+1; i++ {
		wantStatus(t, "bob is not the root", f.bob.dmPost(dm.ID, "x"), http.StatusCreated)
	}
}

// When an accomplice leaves the group DM after adding a silent victim, the
// broken adder chain fails safe and binds the creator without throttling
// unrelated members (R12-02).
func TestAccompliceLeavingStillBindsTheCreator(t *testing.T) {
	f := newDMFixture(t, false)
	dm := f.alice.mustDM(t, f.bob, f.carol)
	wantStatus(t, "bob writes", f.bob.dmPost(dm.ID, "hi"), http.StatusCreated)
	wantStatus(t, "carol writes", f.carol.dmPost(dm.ID, "hi"), http.StatusCreated)
	wantStatus(t, "bob adds dave", f.bob.post("/api/dms/"+dm.ID.String()+"/members", map[string]any{"user_id": f.dave.user.ID}), http.StatusOK)
	wantStatus(t, "bob leaves", f.bob.delete("/api/dms/"+dm.ID.String()+"/members/@me"), http.StatusNoContent)
	for i := 0; i < messages.MaxUnheardGroupMessagesPerHour; i++ {
		wantStatus(t, "creator writes", f.alice.dmPost(dm.ID, "spam"), http.StatusCreated)
	}
	wantStatus(t, "creator over the bound", f.alice.dmPost(dm.ID, "spam"), http.StatusTooManyRequests)
	for i := 0; i < messages.MaxUnheardGroupMessagesPerHour+1; i++ {
		wantStatus(t, "carol is unrelated", f.carol.dmPost(dm.ID, "ok"), http.StatusCreated)
	}
}

// When an accomplice's added_by is cleared (simulating erasure ON DELETE SET
// NULL), the broken adder chain fails safe and binds the creator without
// throttling unrelated members (R12-02).
func TestAccompliceWithNullAddedByStillBindsTheCreator(t *testing.T) {
	f := newDMFixture(t, false)
	dm := f.alice.mustDM(t, f.bob, f.carol)
	wantStatus(t, "bob writes", f.bob.dmPost(dm.ID, "hi"), http.StatusCreated)
	wantStatus(t, "carol writes", f.carol.dmPost(dm.ID, "hi"), http.StatusCreated)
	wantStatus(t, "bob adds dave", f.bob.post("/api/dms/"+dm.ID.String()+"/members", map[string]any{"user_id": f.dave.user.ID}), http.StatusOK)
	if _, err := f.a.db.Exec(context.Background(), `UPDATE dm_members SET added_by = NULL WHERE channel_id = $1 AND user_id = $2`, dm.ID, f.bob.user.ID); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < messages.MaxUnheardGroupMessagesPerHour; i++ {
		wantStatus(t, "creator writes", f.alice.dmPost(dm.ID, "spam"), http.StatusCreated)
	}
	wantStatus(t, "creator over the bound", f.alice.dmPost(dm.ID, "spam"), http.StatusTooManyRequests)
	for i := 0; i < messages.MaxUnheardGroupMessagesPerHour+1; i++ {
		wantStatus(t, "carol is unrelated", f.carol.dmPost(dm.ID, "ok"), http.StatusCreated)
	}
}
