//go:build integration

package talks

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

func TestPresenceEventsAreNeverDroppedUnderAFlood(t *testing.T) {
	w := newTalksWorld(t)
	w.mgr.EmptyGrace = time.Hour
	talk, err := w.mgr.Open(t.Context(), w.alice.ID, w.lobby.ID)
	if err != nil {
		t.Fatal(err)
	}
	// Far more events than any fixed queue holds, none applied yet.
	for i := 0; i < 3000; i++ {
		guest := uuid.New()
		w.mgr.OnPresence(guest, talk.ID, true)
		w.mgr.OnPresence(guest, talk.ID, false)
	}
	w.mgr.OnPresence(w.bob.ID, talk.ID, true)
	for w.mgr.applyNext() {
	}
	w.mgr.mu.Lock()
	members := append([]uuid.UUID(nil), w.mgr.talks[talk.ID].members...)
	w.mgr.mu.Unlock()
	if len(members) != 1 || members[0] != w.bob.ID {
		t.Fatalf("members after the flood: %v", members)
	}
}

func TestAnEmptyTalkWithAJoinOnItsWayIsNotRemoved(t *testing.T) {
	w := newTalksWorld(t)
	w.mgr.EmptyGrace = time.Hour
	talk, err := w.mgr.Open(t.Context(), w.alice.ID, w.lobby.ID)
	if err != nil {
		t.Fatal(err)
	}
	w.mgr.OnPresence(w.bob.ID, talk.ID, true) // queued, not applied when the countdown ends
	w.mgr.RemoveIfEmpty(talk.ID)
	if !w.exists(t, talk.ID) {
		t.Fatal("the countdown removed a Talk somebody was just joining")
	}
	for w.mgr.applyNext() {
	}
	w.mgr.RemoveIfEmpty(talk.ID)
	if !w.exists(t, talk.ID) {
		t.Fatal("an occupied Talk was removed")
	}
	w.leave(talk.ID, w.bob.ID)
	w.mgr.RemoveIfEmpty(talk.ID)
	if w.exists(t, talk.ID) {
		t.Fatal("an empty Talk with nothing pending should go")
	}
}

// A guest is no company for a temporary Talk: they do not lead it, and it does
// not stay open for them. A member who was a guest once is a member.
func TestGuestsNeitherLeadATalkNorKeepItOpen(t *testing.T) {
	w := newTalksWorld(t)
	w.mgr.EmptyGrace = time.Hour
	guest, former := perm.NewGuestID(), perm.NewGuestID()
	if _, err := w.p.Exec(t.Context(), `INSERT INTO users (id, username, display_name, password_hash) VALUES ($1, 'former_t', 'Max', 'x')`, former); err != nil {
		t.Fatal(err)
	}
	for _, next := range []uuid.UUID{w.bob.ID, former} {
		talk, err := w.mgr.Open(t.Context(), w.alice.ID, w.lobby.ID)
		if err != nil {
			t.Fatal(err)
		}
		w.join(talk.ID, w.alice.ID)
		w.join(talk.ID, guest) // seated longer than the next member
		w.join(talk.ID, next)
		w.leave(talk.ID, w.alice.ID)
		if !w.mgr.IsLeader(talk.ID, next) {
			t.Errorf("the member %s does not lead", next)
		}
		w.leave(talk.ID, next)
		if leader, led := w.mgr.Leader(talk.ID); led {
			t.Errorf("%s leads although only a guest is there", leader)
		}
		w.mgr.RemoveIfEmpty(talk.ID)
		if w.exists(t, talk.ID) {
			t.Error("the Talk stays open for a guest")
		}
	}
}
