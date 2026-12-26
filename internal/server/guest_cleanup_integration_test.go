//go:build integration

package server

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
)

const day = 24 * time.Hour

// cleanUpWorld has a chat with guests in every state a clean-up meets. Each has
// a name and a word of their own, and no word stands anywhere but where they
// wrote it.
type cleanUpWorld struct {
	*app
	owner, anna *client
	chat        uuid.UUID
}

func newCleanUpWorld(t *testing.T) *cleanUpWorld {
	t.Helper()
	openEverything(t)
	a := newApp(t, false)
	w := &cleanUpWorld{app: a, owner: a.seedAdmin()}
	w.anna = a.quickMember(w.owner, "anna")
	w.chat = a.createChannel(w.owner, "general", "text")
	a.router.guests.RetentionDays, a.router.guests.AddressDays = 7, 7
	return w
}

// guest comes in over a link of their own, writes word if there is one, and
// has the visit ended unless they stay.
func (w *cleanUpWorld) guest(name, word string, stays bool) (id, msg uuid.UUID) {
	w.t.Helper()
	l := makeGuestLink(w.t, w.owner, map[string]any{"channel_id": w.chat})
	c, me := comeIn(w.t, w.app, l.Code, name)
	if word != "" {
		res := c.post("/api/guest/messages", map[string]any{"text": word})
		wantStatus(w.t, name+" writes", res, http.StatusCreated)
		var m struct {
			ID uuid.UUID `json:"id"`
		}
		res.decode(w.t, &m)
		msg = m.ID
	}
	if !stays {
		wantStatus(w.t, name+" leaves", c.post("/api/guest/leave", nil), http.StatusNoContent)
	}
	return me.ID, msg
}

// after runs the clean-up as it would run that much later.
func (w *cleanUpWorld) after(d time.Duration) {
	w.t.Helper()
	if err := w.router.guests.CleanUp(context.Background(), d); err != nil {
		w.t.Fatal(err)
	}
}

func (w *cleanUpWorld) wantGone(what string, words ...string) {
	w.t.Helper()
	for _, word := range words {
		if left := w.everyRowMentioning(word); len(left) != 0 {
			w.t.Errorf("%s: %q still stands in %v", what, word, left)
		}
	}
}

func (w *cleanUpWorld) wantThere(what string, words ...string) {
	w.t.Helper()
	for _, word := range words {
		if len(w.everyRowMentioning(word)) == 0 {
			w.t.Errorf("%s: %q is gone", what, word)
		}
	}
}

func TestAWeekAfterTheVisitNothingOfAGuestIsLeft(t *testing.T) {
	w := newCleanUpWorld(t)
	max, msg := w.guest("Quoxmax", "wordofmaxq", true)
	answer := w.owner.post("/api/channels/"+w.chat.String()+"/messages", map[string]any{"content": "answerofowner", "reply_to_id": msg})
	wantStatus(t, "answer", answer, http.StatusCreated)
	wantStatus(t, "pin", w.owner.put("/api/channels/"+w.chat.String()+"/messages/"+msg.String()+"/pin", nil), http.StatusOK)
	wantStatus(t, "timeout, which names them in the log", w.owner.post("/api/admin/users/"+max.String()+"/timeout", map[string]any{"duration_seconds": 60, "reason": "reasonaboutmax"}), http.StatusOK)
	wantStatus(t, "sent away", w.owner.delete("/api/guests/"+max.String()), http.StatusNoContent)
	zoe, _ := w.guest("Quoxzoe", "", false)
	w.guest("Quoxtim", "wordoftimq", true)
	former, _ := w.guest("Quoxmia", "wordofmiaq", true)
	w.sql(`DELETE FROM guests WHERE user_id = $1`, former)
	w.sql(`UPDATE users SET is_guest = FALSE, username = 'mia', password_hash = 'x', taken_in_by = $2 WHERE id = $1`, former, w.anna.user.ID)

	names := []string{"Quoxmax", "wordofmaxq", "reasonaboutmax", "Quoxzoe", "Quoxtim", "wordoftimq", "Quoxmia", "wordofmiaq", "answerofowner"}
	w.after(7*day - time.Minute)
	w.wantThere("a minute before the week is over", names...)

	w.after(7*day + time.Minute)
	w.wantGone("after a week", "Quoxmax", "wordofmaxq", "reasonaboutmax", "Quoxzoe", zoe.String())
	w.wantThere("who is inside, who became a member, and answers", "Quoxtim", "wordoftimq", "Quoxmia", "wordofmiaq", "answerofowner")
	if n := w.countRows(`SELECT COUNT(*) FROM users WHERE id = $1 AND is_guest AND display_name = 'Deleted member' AND deleted_at IS NOT NULL`, max); n != 1 {
		t.Error("the writer of an answered message has no tombstone with the mark of a guest")
	}
	if n := w.countRows(`SELECT COUNT(*) FROM audit_log WHERE target_id = $1::text AND details = '{}' AND target_name = '' AND action = 'moderation.timeout'`, max); n != 1 {
		t.Error("the log lost what the moderator did, or still says to whom")
	}
	if n := w.countRows(`SELECT COUNT(*) FROM audit_log WHERE action = 'auth.account_delete'`); n != 0 {
		t.Error("the clean-up itself stands in the log")
	}
	if n := w.countRows(`SELECT COUNT(*) FROM messages WHERE id = $1 AND content = '' AND NOT is_pinned`, msg); n != 1 {
		t.Error("the message is not left empty and unpinned")
	}
	if n := w.countRows(`SELECT COUNT(*) FROM users WHERE id = $1 AND username = 'mia' AND deleted_at IS NULL`, former); n != 1 {
		t.Error("a former guest was touched")
	}
}

// A report that is open keeps who it is about, but not for ever.
func TestAnOpenReportKeepsAGuest(t *testing.T) {
	for name, tc := range map[string]struct {
		resolve bool
		after   time.Duration
		kept    bool
	}{
		"open, after a week":        {false, 8 * day, true},
		"open, after thirty days":   {false, 30*day - time.Minute, true},
		"open, a minute longer":     {false, 30*day + time.Minute, false},
		"closed, after a week":      {true, 7*day + time.Minute, false},
		"closed, before that":       {true, 7*day - time.Minute, true},
		"open, long after its time": {false, 90 * day, false},
	} {
		t.Run(name, func(t *testing.T) {
			w := newCleanUpWorld(t)
			_, msg := w.guest("Quoxben", "wordofbenq", false)
			res := w.anna.post("/api/messages/"+msg.String()+"/report", map[string]any{"category": "spam", "note": "noteofanna"})
			wantStatus(t, "report", res, http.StatusCreated)
			if tc.resolve {
				w.sql(`UPDATE message_reports SET status = 'resolved', resolved_at = NOW()`)
			}
			w.after(tc.after)
			if tc.kept {
				w.wantThere(name, "Quoxben", "wordofbenq")
			} else {
				w.wantGone(name, "Quoxben", "wordofbenq")
			}
			w.wantThere("the report itself", "noteofanna")
		})
	}
}

// More than one run may do: each erases a few, a new server goes on, and one
// that cannot be erased does not hold up the others.
func TestTheCleanUpGoesOnWhereItStopped(t *testing.T) {
	w := newCleanUpWorld(t)
	var all []uuid.UUID
	for range 8 {
		id, _ := w.guest("Quoxeve", "wordofeveq", false)
		all = append(all, id)
	}
	w.sql(`CREATE FUNCTION refuse_first() RETURNS trigger AS $$ BEGIN IF OLD.id = '` + all[0].String() + `' THEN RAISE EXCEPTION 'planted'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`)
	w.sql(`CREATE TRIGGER refuse_first BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION refuse_first()`)
	planted := true
	heal := func() {
		if planted {
			w.sql(`DROP TRIGGER refuse_first ON users`)
			w.sql(`DROP FUNCTION refuse_first()`)
			planted = false
		}
	}
	t.Cleanup(heal)
	left := func() int { return w.countRows(`SELECT COUNT(*) FROM guests WHERE user_id = ANY($1)`, all) }
	ctx := context.Background()
	if err := w.router.guests.CleanUp(ctx, 8*day); err == nil {
		t.Error("a failure is not reported")
	}
	if n := left(); n != 4 {
		t.Fatalf("%d are left after one run, want 4: five were tried, one failed", n)
	}
	w.after(8 * day)
	if n := left(); n != 1 {
		t.Fatalf("%d are left, want only the one that fails", n)
	}
	heal()
	w.after(8*day + time.Hour) // later the failed one is tried again
	if n := left(); n != 0 {
		t.Error("the one that failed is never tried again")
	}
	w.wantGone("all of them", "Quoxeve", "wordofeveq")
}

func TestLinksAndAddressesOfGuestsAreForgotten(t *testing.T) {
	w := newCleanUpWorld(t)
	w.guest("Quoxpat", "", true)
	w.sql(`UPDATE guest_links SET closed_at = NOW()`)
	tags := func() int { return w.countRows(`SELECT COUNT(*) FROM guests WHERE net_tag IS NOT NULL`) }
	links := func() int { return w.countRows(`SELECT COUNT(*) FROM guest_links`) }
	w.after(day - time.Minute)
	if tags() != 1 {
		t.Error("the hash of the address is gone before the day is over")
	}
	w.after(day + time.Minute)
	if tags() != 0 {
		t.Error("the hash of the address is kept")
	}
	w.after(31 * day)
	if links() != 1 {
		t.Error("the link of a running visit is gone")
	}
	w.sql(`UPDATE guests SET ended_at = NOW()`)
	w.after(30*day - time.Minute)
	if links() != 1 {
		t.Error("the link is gone before its time")
	}
	w.after(30*day + time.Minute)
	if links() != 0 {
		t.Error("the link is kept")
	}
}

// Whoever is no guest of the past is left alone, whatever asks for it.
func TestErasingAGuestTouchesNobodyElse(t *testing.T) {
	w := newCleanUpWorld(t)
	inside, _ := w.guest("Quoxkim", "wordofkimq", true)
	former, _ := w.guest("Quoxmia", "wordofmiaq", false)
	w.sql(`UPDATE users SET is_guest = FALSE, username = 'mia', password_hash = 'x' WHERE id = $1`, former)
	for name, id := range map[string]uuid.UUID{"a member": w.anna.user.ID, "a guest who is inside": inside, "a former guest": former, "nobody": uuid.New()} {
		if erased, err := w.router.guests.Eraser.EraseGuest(context.Background(), id, nil); err != nil || erased {
			t.Errorf("%s: erased %t, %v", name, erased, err)
		}
	}
	if n := w.countRows(`SELECT COUNT(*) FROM users WHERE username LIKE $1 || '%'`, auth.DeletedUsernamePrefix); n != 0 {
		t.Errorf("%d were erased", n)
	}
	if !strings.Contains(string(w.anna.get("/api/auth/me").body), "anna") {
		t.Error("the member is gone")
	}
}
