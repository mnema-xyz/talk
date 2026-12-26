//go:build integration

package server

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/bot"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/raid"
)

// What members, moderators and bots meet of a guest: people who came in
// through a link are no members, so they are not listed or counted, and nobody
// can reach them like one (internal/perm/guest.go). guest_wall covers what the
// guests themselves cannot do.

// placeOf is the channel a guest came to.
func (a *app) placeOf(guest uuid.UUID) (id uuid.UUID) {
	a.t.Helper()
	if err := a.db.QueryRow(context.Background(), `SELECT l.channel_id FROM guests g JOIN guest_links l ON l.id = g.link_id WHERE g.user_id = $1`, guest).Scan(&id); err != nil {
		a.t.Fatal(err)
	}
	return id
}

func openTalksToGuests(t *testing.T) {
	t.Cleanup(perm.OpenGuestsForTests(perm.GuestsOpen{Talk: true}))
}

func TestAGuestIsInNoListOfMembers(t *testing.T) {
	openTalksToGuests(t)
	a := newApp(t, false)
	admin := a.seedAdmin()
	guest := a.newGuest(admin)
	for _, path := range []string{"/api/members", "/api/admin/users"} {
		res := admin.get(path)
		wantStatus(t, path, res, http.StatusOK)
		if strings.Contains(string(res.body), guest.String()) || !strings.Contains(string(res.body), admin.user.ID.String()) {
			t.Errorf("%s: %s", path, res.body)
		}
	}
	var first struct {
		Hidden bool `json:"hidden"`
	}
	admin.get("/api/admin/first-run").decode(t, &first)
	if first.Hidden {
		t.Error("a guest makes a new community look like an old one: its checklist is hidden")
	}
	if s, err := raid.Get(context.Background(), a.db); err != nil || s.JoinedInWindow != 1 {
		t.Errorf("%d joined, %v; want the admin alone", s.JoinedInWindow, err)
	}
}

func TestAGuestsProfileIsForWhoSeesTheirPlace(t *testing.T) {
	openTalksToGuests(t)
	a := newApp(t, false)
	admin := a.seedAdmin()
	anna := a.register(admin, "anna")
	guest := a.newGuest(admin)
	profile := "/api/users/" + guest.String()

	a.sql(`UPDATE users SET bio = 'not for the card', message_count = 7 WHERE id = $1`, guest)
	res := anna.get(profile)
	wantStatus(t, "a member of the Talk", res, http.StatusOK)
	if body := string(res.body); !strings.Contains(body, `"Max"`) || strings.Contains(body, "not for the card") || strings.Contains(body, "message_count") {
		t.Errorf("card: %s", body)
	}
	a.sql(`UPDATE guests SET ended_at = NOW()`)
	wantStatus(t, "after the visit", anna.get(profile), http.StatusOK)

	wantStatus(t, "hide the Talk", putOverwrites(admin, "channels", a.placeOf(guest), overwrite("role", everyoneID(t, admin), 0, perm.ViewChannel)), http.StatusNoContent)
	hidden, missing := anna.get(profile), anna.get("/api/users/"+uuid.NewString())
	if hidden.status != http.StatusNotFound || string(hidden.body) != string(missing.body) {
		t.Errorf("the guest of a hidden Talk: %d %s, nobody at all: %d %s", hidden.status, hidden.body, missing.status, missing.body)
	}
	wantStatus(t, "who sees the hidden Talk", admin.get(profile), http.StatusOK)
	a.sql(`DELETE FROM guest_links`)
	wantStatus(t, "without a place", admin.get(profile), http.StatusNotFound)
}

func TestNobodyTreatsAGuestLikeAMember(t *testing.T) {
	openTalksToGuests(t)
	a := newApp(t, false)
	admin := a.seedAdmin()
	guest := a.newGuest(admin)
	base := "/api/admin/users/" + guest.String()
	role := createRole(t, admin, "Staff", 0)
	for name, tc := range map[string]struct {
		res  response
		want int
	}{
		"conversation": {admin.post("/api/dms", map[string]any{"user_ids": []uuid.UUID{guest}}), http.StatusForbidden},
		"role":         {admin.put(base+"/roles", map[string]any{"role_ids": []uuid.UUID{role}}), http.StatusNotFound},
		"overwrite":    {putOverwrites(admin, "channels", a.placeOf(guest), overwrite("member", guest, perm.Video, 0)), http.StatusBadRequest},
		"status line":  {admin.put(base+"/status", map[string]any{"status_text": "hello"}), http.StatusNotFound},
		"activity":     {admin.post(base+"/activity-view", nil), http.StatusNotFound},
	} {
		if tc.res.status != tc.want {
			t.Errorf("%s: %d %s, want %d", name, tc.res.status, tc.res.body, tc.want)
		}
	}
	if n := a.countRows(`SELECT (SELECT COUNT(*) FROM user_roles WHERE user_id = $1) + (SELECT COUNT(*) FROM permission_overwrites WHERE user_id = $1) + (SELECT COUNT(*) FROM dm_members WHERE user_id = $1)`, guest); n != 0 {
		t.Errorf("%d rows make the guest a member", n)
	}
}

func TestAGuestIsMentionedByNameOnly(t *testing.T) {
	openTalksToGuests(t)
	a := newApp(t, false)
	admin := a.seedAdmin()
	anna := a.register(admin, "anna")
	guest := a.newGuest(admin)
	talk := a.placeOf(guest)
	mentions := func(id uuid.UUID) int {
		return a.countRows(`SELECT COUNT(*) FROM message_mentions WHERE user_id = $1`, id)
	}
	a.send(admin, talk, "hello @all")
	if g, m := mentions(guest), mentions(anna.user.ID); g != 0 || m != 1 {
		t.Fatalf("@all: %d mentions of the guest, %d of a member", g, m)
	}
	a.send(admin, talk, "hello @guest-"+guest.String()[:8])
	if n := mentions(guest); n != 1 {
		t.Fatalf("by name: %d mentions of the guest", n)
	}
}

func TestTheAuditLogNamesAGuestByTheNameTheyCameInWith(t *testing.T) {
	openTalksToGuests(t)
	a := newApp(t, false)
	admin := a.seedAdmin()
	guest := a.newGuest(admin)
	talk := a.placeOf(guest)
	user := "/api/admin/users/" + guest.String()
	a.sql(`INSERT INTO messages (channel_id, user_id, content) VALUES ($1, $2, 'spam')`, talk, guest)
	wantStatus(t, "timeout", admin.post(user+"/timeout", map[string]any{"duration_seconds": 600, "reason": "x"}), http.StatusOK)
	wantStatus(t, "bulk delete", admin.post("/api/channels/"+talk.String()+"/messages/bulk-delete", map[string]any{"user_id": guest, "count": 5}), http.StatusOK)
	wantStatus(t, "ban", admin.post(user+"/ban", map[string]any{"duration_seconds": 600}), http.StatusNoContent)
	if n := a.countRows(`SELECT COUNT(*) FROM audit_log WHERE target_id = $1::text AND target_name = 'Max'`, guest); n < 3 {
		t.Errorf("%d entries about the guest name Max, want the timeout, the deletion and the ban", n)
	}
	if n := a.countRows(`SELECT COUNT(*) FROM audit_log WHERE target_id = $1::text AND target_name <> 'Max'
		OR details->>'author_id' = $1::text AND details->>'author_name' <> 'Max'`, guest); n != 0 {
		t.Errorf("%d entries give the guest another name", n)
	}
	a.sql(`UPDATE users SET is_guest = FALSE, username = 'max' WHERE id = $1`, guest)
	wantStatus(t, "unban", admin.delete(user+"/ban"), http.StatusNoContent)
	if n := a.countRows(`SELECT COUNT(*) FROM audit_log WHERE target_id = $1::text AND target_name = 'max'`, guest); n != 1 {
		t.Errorf("%d entries name the former guest by their username, want the last one", n)
	}
}

func TestAWaveOfGuestsIsNoRaid(t *testing.T) {
	f := newAutomodFixture(t)
	f.addRule(map[string]any{"kind": "raid", "name": "Raid protection", "enabled": true, "action": "flag",
		"config": map[string]any{"joins": 2, "window_seconds": 600, "restrict_seconds": 300}})
	f.a.sql(`UPDATE users SET created_at = NOW() - INTERVAL '1 day'`)
	var guests []uuid.UUID
	for range 30 {
		id := perm.NewGuestID()
		f.a.sql(`INSERT INTO users (id, username, display_name, password_hash, is_guest) VALUES ($1, 'guest-' || $2, 'Max', '!guest', TRUE)`, id, id.String()[:8])
		guests = append(guests, id)
	}
	for _, name := range []string{"anna", "ben"} {
		wantStatus(t, "a new member beside thirty guests", f.say(f.a.register(f.admin, name), f.general, "hi"), http.StatusCreated)
	}
	// The third new member begins a raid: it covers the members, not the guests.
	wantStatus(t, "control: three new members are a raid", f.say(f.a.register(f.admin, "carol"), f.general, "hi"), http.StatusForbidden)
	if n := f.a.countRows(`SELECT COUNT(*) FROM users WHERE id = ANY($1) AND timeout_until IS NOT NULL`, guests); n != 0 {
		t.Errorf("%d guests were restricted as new members", n)
	}
}

func TestABotCannotBeHandedAGuest(t *testing.T) {
	openTalksToGuests(t)
	cf := newComponentsFixture(t)
	guest := cf.a.newGuest(cf.owner)
	talk := cf.a.placeOf(guest)
	wantStatus(t, "bot in the Talk", putOverwrites(cf.owner, "channels", talk, overwrite("role", cf.roleID, perm.ViewChannel, 0)), http.StatusNoContent)
	wantStatus(t, "register", cf.client.post(bot.BasePath+"/commands", pingCommand), http.StatusOK)
	cmd := channelCommands(t, cf.max, talk)[0]
	run := func(who uuid.UUID) response {
		return cf.max.post("/api/channels/"+talk.String()+"/interactions", map[string]any{"command_id": cmd.ID, "options": map[string]any{"text": "x", "who": who}})
	}
	m := cf.postWithComponents(t, talk, "Choose", []map[string]any{selectRow(5, "who", nil)})
	pick := func(who uuid.UUID) response { return click(cf.max, talk, m.ID, "who", who.String()) }

	wantStatus(t, "control: a command with a member", run(cf.max.user.ID), http.StatusAccepted)
	wantStatus(t, "control: a list with a member", pick(cf.max.user.ID), http.StatusAccepted)
	wantStatus(t, "a command with a guest", run(guest), http.StatusBadRequest)
	wantStatus(t, "a list with a guest", pick(guest), http.StatusBadRequest)
}

func TestAReminderSaysThatAGuestWroteTheMessage(t *testing.T) {
	openTalksToGuests(t)
	f := newLaterFixture(t)
	guest := f.a.newGuest(f.owner)
	mine := f.a.send(f.owner, f.channel, "from a member")
	theirs := f.a.send(f.owner, f.channel, "from a guest")
	f.a.sql(`UPDATE messages SET user_id = $2 WHERE id = $1`, theirs, guest)
	for msg, want := range map[uuid.UUID]bool{mine: false, theirs: true} {
		wantStatus(t, "create", f.remind(f.alice, msg, inFuture(time.Hour)), http.StatusCreated)
		f.sweep(t)
		if got := f.push.take(); len(got) != 1 || got[0].Gone || got[0].SenderGuest != want {
			t.Errorf("push: %+v, want a guest: %v", got, want)
		}
	}
}
