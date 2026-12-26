//go:build integration

package server

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/testutil"
)

// during holds the rows sql locks, starts what waits for them, does meanwhile
// once it waits and lets go.
func (w *cleanUpWorld) during(sql string, id uuid.UUID, waits, meanwhile func()) {
	w.t.Helper()
	ctx := context.Background()
	done := make(chan struct{})
	err := pgx.BeginFunc(ctx, w.db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, sql, id); err != nil {
			return err
		}
		go func() { defer close(done); waits() }()
		if err := testutil.AwaitLockWaiters(ctx, w.db, 1, 0); err != nil {
			return err
		}
		meanwhile()
		return nil
	})
	if err != nil {
		w.t.Fatal(err)
	}
	<-done
}

const (
	holdAccount = `SELECT 1 FROM users WHERE id = $1 FOR UPDATE`
	holdLinks   = `SELECT 1 FROM guest_links WHERE id IN (SELECT link_id FROM guests WHERE user_id = $1) FOR UPDATE`
)

// heldAndLater are a guest without traces and two whose ids sort after theirs,
// so a clean-up that waits for the first has not locked the others yet.
func (w *cleanUpWorld) heldAndLater() (held, target, former uuid.UUID) {
	w.t.Helper()
	var all []uuid.UUID
	for _, name := range []string{"Quoxheld", "Quoxtarget", "Quoxtarget"} {
		id, _ := w.guest(name, "", false)
		all = append(all, id)
	}
	slices.SortFunc(all, func(a, b uuid.UUID) int { return strings.Compare(a.String(), b.String()) })
	for i, name := range []string{"Quoxheld", "Quoxtarget", "Quoxtarget"} {
		w.sql(`UPDATE users SET display_name = $2 WHERE id = $1`, all[i], name)
	}
	return all[0], all[1], all[2]
}

// takenIn makes a guest a member in the database.
func (w *cleanUpWorld) takenIn(id uuid.UUID) {
	w.t.Helper()
	w.sql(`DELETE FROM guests WHERE user_id = $1`, id)
	w.sql(`UPDATE users SET is_guest = FALSE, username = 'mia', display_name = 'Quoxmia', password_hash = 'x' WHERE id = $1`, id)
}

func (w *cleanUpWorld) cleanUp(d time.Duration) func() {
	return func() {
		if err := w.router.guests.CleanUp(context.Background(), d); err != nil {
			w.t.Error(err)
		}
	}
}

func TestWhatModerationWritesDuringACleanUpIsNotLeftBehind(t *testing.T) {
	for name, act := range map[string]func(w *cleanUpWorld, route string){
		"a timeout": func(w *cleanUpWorld, route string) {
			wantStatus(w.t, "timeout", w.owner.post(route+"/timeout", map[string]any{"duration_seconds": 60, "reason": "secretreason99"}), http.StatusOK)
		},
		"a note": func(w *cleanUpWorld, route string) {
			wantStatus(w.t, "note", w.owner.post(route+"/moderation/notes", map[string]any{"body": "keep this moderator note"}), http.StatusCreated)
		},
	} {
		t.Run(name, func(t *testing.T) {
			w := newCleanUpWorld(t)
			held, target, former := w.heldAndLater()
			w.during(holdAccount, held, w.cleanUp(8*day), func() {
				act(w, "/api/admin/users/"+target.String())
				w.takenIn(former)
			})
			w.after(8 * day)
			w.wantGone("forgotten", "Quoxtarget", "secretreason99")
			if n := w.countRows(`SELECT COUNT(*) FROM moderation_notes n WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = n.subject_id)`); n != 0 {
				t.Errorf("%d notes are about nobody", n)
			}
			w.wantThere("whoever is a member by now", "Quoxmia", "anna")
		})
	}
}

func TestACleanUpKeepsTheTombstoneOfAGuestDeletedMeanwhile(t *testing.T) {
	w := newCleanUpWorld(t)
	held, target, former := w.heldAndLater()
	w.during(holdAccount, held, w.cleanUp(8*day), func() {
		wantStatus(t, "delete now", eraseGuest(w.owner, target), http.StatusNoContent)
		w.takenIn(former)
	})
	if n := w.countRows(`SELECT COUNT(*) FROM users WHERE id = $1 AND is_guest AND deleted_at IS NOT NULL`, target); n != 1 {
		t.Errorf("%d tombstones are left", n)
	}
	w.wantThere("whoever is a member by now", "Quoxmia", "anna")
}

func TestARefusedDeletionLeavesAGuestInside(t *testing.T) {
	w := newCleanUpWorld(t)
	ben, msg := w.guest("Quoxben", "wordofbenq", true)
	var res response
	w.during(holdLinks, ben, func() { res = eraseGuest(w.owner, ben) }, func() {
		wantStatus(t, "report", w.anna.post("/api/messages/"+msg.String()+"/report", map[string]any{"category": "spam"}), http.StatusCreated)
	})
	wantStatus(t, "a report came first", res, http.StatusConflict)
	w.wantUntouched(ben)
	w.wantThere("the guest and the member", "Quoxben", "wordofbenq", "anna")
}

func TestARefusedDeletionLeavesANewMemberAndTheirLink(t *testing.T) {
	w := newCleanUpWorld(t)
	l := makeGuestLink(t, w.owner, map[string]any{"channel_id": w.chat})
	max, me := comeIn(t, w.app, l.Code, "Quoxmax")
	wantStatus(t, "ask", max.post("/api/guest/membership", nil), http.StatusNoContent)
	wantStatus(t, "take in", w.owner.put("/api/guests/"+me.ID.String()+"/membership", nil), http.StatusNoContent)
	var res response
	w.during(holdLinks, me.ID, func() { res = eraseGuest(w.owner, me.ID) }, func() {
		wantStatus(t, "sign up", max.post("/api/guest/signup", map[string]any{"username": "maxm", "password": "a long enough password"}), http.StatusCreated)
	})
	wantStatus(t, "a member by now", res, http.StatusConflict)
	if n := w.countRows(`SELECT COUNT(*) FROM guest_links WHERE ask`); n != 0 {
		t.Error("the link asks although nobody was sent away")
	}
	wantStatus(t, "the new member", max.get("/api/auth/me"), http.StatusOK)
}

// wantUntouched says that a guest was neither sent away nor made their link ask.
func (w *cleanUpWorld) wantUntouched(id uuid.UUID) {
	w.t.Helper()
	if n := w.countRows(`SELECT COUNT(*) FROM guests WHERE user_id = $1 AND ended_at IS NULL`, id); n != 1 {
		w.t.Error("the guest was sent away")
	}
	if n := w.countRows(`SELECT COUNT(*) FROM guest_links WHERE ask`); n != 0 {
		w.t.Error("the link asks")
	}
}

func TestAGuestReportedDuringACleanUpIsKept(t *testing.T) {
	w := newCleanUpWorld(t)
	// A chat each: a report keeps, and locks, the messages around it too.
	first, firstMsg := w.guest("Quoxone", "wordofoneq", false)
	w.chat = w.createChannel(w.owner, "other", "text")
	second, secondMsg := w.guest("Quoxtwo", "wordoftwoq", false)
	// The clean-up locks in the order of the ids, so it waits at the smaller one
	// and has not locked the other, who is the one reported.
	held, reported, msg, gone, kept := first, second, secondMsg, []string{"Quoxone", "wordofoneq"}, []string{"Quoxtwo", "wordoftwoq", "anna"}
	if second.String() < first.String() {
		held, reported, msg, gone, kept = second, first, firstMsg, []string{"Quoxtwo", "wordoftwoq"}, []string{"Quoxone", "wordofoneq", "anna"}
	}
	w.during(holdAccount, held, w.cleanUp(8*day), func() {
		wantStatus(t, "report", w.anna.post("/api/messages/"+msg.String()+"/report", map[string]any{"category": "spam"}), http.StatusCreated)
	})
	w.wantGone("nothing holds the other", gone...)
	w.wantThere("reported meanwhile, and the member", kept...)
	if n := w.countRows(`SELECT COUNT(*) FROM users WHERE id = $1 AND deleted_at IS NULL`, reported); n != 1 {
		t.Error("the reported guest was erased")
	}
}

// refuseErasure makes the erasure of these accounts fail until the returned
// function runs.
func (w *cleanUpWorld) refuseErasure(who ...uuid.UUID) (heal func()) {
	w.t.Helper()
	for _, id := range who {
		w.sql(`UPDATE users SET bio = 'refuse' WHERE id = $1`, id)
	}
	w.sql(`CREATE FUNCTION refuse_erasure() RETURNS trigger AS $$ BEGIN IF OLD.bio = 'refuse' THEN RAISE EXCEPTION 'planted'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`)
	w.sql(`CREATE TRIGGER refuse_erasure BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION refuse_erasure()`)
	healed := false
	heal = func() {
		if !healed {
			w.sql(`DROP TRIGGER refuse_erasure ON users`)
			w.sql(`DROP FUNCTION refuse_erasure()`)
			healed = true
		}
	}
	w.t.Cleanup(heal)
	return heal
}

func TestAFailedErasureIsTriedAgainWhileOthersBecomeDue(t *testing.T) {
	w := newCleanUpWorld(t)
	failed, _ := w.guest("Quoxfail", "wordoffailq", false)
	heal := w.refuseErasure(failed)
	if err := w.router.guests.CleanUp(context.Background(), 8*day); err == nil {
		t.Fatal("a failure is not reported")
	}
	heal()
	w.guest("Quoxnext", "wordofnextq", false)
	w.after(8*day + time.Hour)
	w.wantGone("both", "Quoxfail", "wordoffailq", "Quoxnext")
	w.wantThere("the member", "anna")
}

func TestTwoCleanUpsAtOnce(t *testing.T) {
	w := newCleanUpWorld(t)
	var all []uuid.UUID
	for range 4 {
		id, _ := w.guest("Quoxfail", "wordoffailq", false)
		all = append(all, id)
	}
	w.refuseErasure(all...)
	done := make(chan error, 2)
	for range 2 {
		go func() { done <- w.router.guests.CleanUp(context.Background(), 8*day) }()
	}
	// One runs after the other: the second leaves out what the first could not do.
	if a, b := <-done, <-done; (a == nil) == (b == nil) {
		t.Errorf("want one of the two to try the failing guests: %v; %v", a, b)
	}
	w.wantThere("the member", "anna")
}
