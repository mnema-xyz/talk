//go:build integration

package server

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/guest"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/testutil"
)

func eraseGuest(c *client, id uuid.UUID) response {
	return c.delete("/api/admin/guests/" + id.String())
}

func TestAnAdministratorDeletesAGuestAtOnce(t *testing.T) {
	w := newCleanUpWorld(t)
	max, msg := w.guest("Quoxmax", "wordofmaxq", false)
	mia, _ := w.guest("Quoxmia", "wordofmiaq", false)
	wantStatus(t, "answer", w.owner.post("/api/channels/"+w.chat.String()+"/messages", map[string]any{"content": "answerofowner", "reply_to_id": msg}), http.StatusCreated)

	wantStatus(t, "a member", eraseGuest(w.anna, max), http.StatusForbidden)
	mod := w.quickMember(w.owner, "mod")
	assignRoles(t, w.owner, mod, createRole(t, w.owner, "mods", perm.KickMembers|perm.BanMembers|perm.ManageChannels|perm.CreateInvites))
	wantStatus(t, "a moderator", eraseGuest(mod, max), http.StatusForbidden)
	wantStatus(t, "nobody", eraseGuest(w.anon(), max), http.StatusUnauthorized)
	w.wantThere("after the refusals", "Quoxmax", "wordofmaxq")

	var all guest.AdminOverview
	res := w.owner.get("/api/admin/guests")
	wantStatus(t, "the list", res, http.StatusOK)
	res.decode(t, &all)
	if len(all.Visits) != 2 || all.Visits[1].ID != max || all.Visits[1].Name != "Quoxmax" || all.Visits[1].EndedAt == nil || *all.Visits[1].ChannelID != w.chat {
		t.Errorf("the list of visits: %+v", all.Visits)
	}

	admin := w.quickMember(w.owner, "boss")
	assignRoles(t, w.owner, admin, createRole(t, w.owner, "bosses", perm.Administrator))
	wantStatus(t, "an administrator", eraseGuest(admin, max), http.StatusNoContent)
	w.wantGone("deleted", "Quoxmax", "wordofmaxq")
	w.wantThere("somebody else's", "Quoxmia", "wordofmiaq", "answerofowner")
	if n := w.countRows(`SELECT COUNT(*) FROM audit_log WHERE action = 'guest.erase' AND actor_id = $1 AND target_id = $2::text AND target_name = '' AND details = '{}'`, admin.user.ID, max); n != 1 {
		t.Errorf("%d entries say who did it and name nobody", n)
	}
	wantStatus(t, "twice", eraseGuest(w.owner, max), http.StatusNotFound)
	wantStatus(t, "the other one", eraseGuest(w.owner, mia), http.StatusNoContent)
}

func TestWhoIsNoGuestIsNotDeletedAsOne(t *testing.T) {
	w := newCleanUpWorld(t)
	former, _ := w.guest("Quoxmia", "wordofmiaq", true)
	w.sql(`DELETE FROM guests WHERE user_id = $1`, former)
	w.sql(`UPDATE users SET is_guest = FALSE, username = 'mia', password_hash = 'x' WHERE id = $1`, former)
	for name, tc := range map[string]struct {
		id     uuid.UUID
		status int
	}{
		"a guest who became a member": {former, http.StatusConflict},
		"a member":                    {w.anna.user.ID, http.StatusNotFound},
		"nobody":                      {uuid.New(), http.StatusNotFound},
		"a guest of another server":   {perm.NewGuestID(), http.StatusNotFound},
		"the Owner":                   {w.owner.user.ID, http.StatusNotFound},
	} {
		wantStatus(t, name, eraseGuest(w.owner, tc.id), tc.status)
	}
	wantStatus(t, "no id", w.owner.delete("/api/admin/guests/x"), http.StatusBadRequest)
	w.wantThere("the former guest", "Quoxmia", "wordofmiaq")
	if n := w.countRows(`SELECT COUNT(*) FROM audit_log WHERE action = 'guest.erase'`); n != 0 {
		t.Errorf("%d refusals stand in the log", n)
	}
}

func TestAnOpenReportStopsTheDeletionOfAGuest(t *testing.T) {
	w := newCleanUpWorld(t)
	ben, msg := w.guest("Quoxben", "wordofbenq", true)
	wantStatus(t, "report", w.anna.post("/api/messages/"+msg.String()+"/report", map[string]any{"category": "spam"}), http.StatusCreated)
	res := eraseGuest(w.owner, ben)
	wantStatus(t, "with an open report", res, http.StatusConflict)
	if !strings.Contains(string(res.body), "report about this guest is open") {
		t.Errorf("the answer does not say why: %s", res.body)
	}
	if n := w.countRows(`SELECT COUNT(*) FROM guests WHERE user_id = $1 AND ended_at IS NULL`, ben); n != 1 {
		t.Error("a refusal ended the visit")
	}
	w.wantThere("kept", "Quoxben", "wordofbenq")
	w.sql(`UPDATE message_reports SET status = 'resolved', resolved_at = NOW()`)
	wantStatus(t, "once it is closed", eraseGuest(w.owner, ben), http.StatusNoContent)
	w.wantGone("deleted", "Quoxben", "wordofbenq")
}

func TestAGuestInATalkIsSentAwayAndDeleted(t *testing.T) {
	openEverything(t)
	a := newApp(t, true)
	owner := a.seedAdmin()
	talk := a.createChannel(owner, "lounge", "voice")
	l := makeGuestLink(t, owner, map[string]any{"channel_id": talk})
	owner.seat(talk)
	max, me := comeIn(t, a, l.Code, "Quoxmax")
	page := max.hopIn()
	page.send("voice_join", voiceJoin(talk))
	page.until("media_room")
	wantStatus(t, "delete", eraseGuest(owner, me.ID), http.StatusNoContent)
	page.until(`"ended":"` + wire.GuestRemoved + `"`)
	wantStatus(t, "their visit", max.get("/api/guest/me"), http.StatusUnauthorized)
	if left := a.everyRowMentioning("Quoxmax"); len(left) != 0 {
		t.Errorf("the name still stands in %v", left)
	}
	if n := a.countRows(`SELECT COUNT(*) FROM guest_links WHERE ask`); n != 1 {
		t.Error("their link lets them in again unasked")
	}
	for _, id := range a.router.Hub.VoiceMembers(talk) {
		if id == me.ID {
			t.Error("they still sit in the Talk")
		}
	}
}

// A report that is filed after the first look, while the deletion waits for the
// account, still keeps the guest.
func TestAReportInTheMiddleStopsTheDeletionOfAGuest(t *testing.T) {
	w := newCleanUpWorld(t)
	ben, _ := w.guest("Quoxben", "wordofbenq", false)
	answer := make(chan response, 1)
	ctx := context.Background()
	err := pgx.BeginFunc(ctx, w.db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, ben); err != nil {
			return err
		}
		go func() { answer <- eraseGuest(w.owner, ben) }()
		if err := testutil.AwaitLockWaiters(ctx, w.db, 1, 0); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO message_reports (reported_user_id, message_id, channel_id, kind, category, snapshot)
			SELECT user_id, id, channel_id, 'channel', 'spam', '{"message": {}, "context": []}' FROM messages WHERE user_id = $1`, ben)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	wantStatus(t, "a report came first", <-answer, http.StatusConflict)
	w.wantThere("kept", "Quoxben", "wordofbenq")
}

// Several administrators at once: one of them deletes the guest.
func TestDeletingAGuestTwiceAtOnce(t *testing.T) {
	w := newCleanUpWorld(t)
	for range 5 {
		id, _ := w.guest("Quoxeve", "wordofeveq", true)
		answers := make(chan int, 4)
		for range 4 {
			go func() { answers <- eraseGuest(w.owner, id).status }()
		}
		done := 0
		for range 4 {
			switch got := <-answers; got {
			case http.StatusNoContent:
				done++
			case http.StatusNotFound:
			default:
				t.Errorf("one of four answered %d", got)
			}
		}
		if done != 1 {
			t.Errorf("%d of four deleted the guest", done)
		}
	}
	w.wantGone("deleted", "Quoxeve", "wordofeveq")
}
