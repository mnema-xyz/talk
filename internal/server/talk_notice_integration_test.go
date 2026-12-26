//go:build integration

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/chat/talks"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/talknotice"
)

type talkNoticeWorld struct {
	a            *app
	owner, alice *client
}

func newTalkNoticeWorld(t *testing.T) *talkNoticeWorld {
	t.Helper()
	a := newApp(t, false)
	owner := a.seedAdmin()
	return &talkNoticeWorld{a: a, owner: owner, alice: a.register(owner, "alice")}
}

func (w *talkNoticeWorld) talk(name string) uuid.UUID {
	return w.a.createChannel(w.owner, name, "voice")
}

func ring(c *client, talk uuid.UUID, zone string) response {
	return c.put("/api/channels/"+talk.String()+"/talk-notice", map[string]any{"time_zone": zone})
}

func silence(c *client, talk uuid.UUID) response {
	return c.delete("/api/channels/" + talk.String() + "/talk-notice")
}

func settingsOf(t *testing.T, c *client) (got talknotice.Settings) {
	t.Helper()
	res := c.get("/api/me/talk-notices")
	wantStatus(t, "talk notices", res, http.StatusOK)
	res.decode(t, &got)
	return got
}

func (w *talkNoticeWorld) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := w.a.db.Exec(context.Background(), sql, args...); err != nil {
		t.Fatal(err)
	}
}

// Shut until it is released: every method and every caller matches an unknown
// /api path in status, body and headers, and nothing is written.
func TestTheTalkNoticeRoutesDoNotExistWhileShut(t *testing.T) {
	t.Cleanup(talknotice.ShutForTests())
	a := newApp(t, false)
	owner := a.seedAdmin()
	talk := a.createChannel(owner, "lounge", "voice")
	guest := a.newGuest(owner)
	anon := a.anon()

	pairs := [][2]string{
		{"/api/me/talk-notices", "/api/me/no-such-route"},
		{"/api/channels/" + talk.String() + "/talk-notice", "/api/channels/" + talk.String() + "/no-such-route"},
	}
	methods := []string{http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodOptions}
	headers := []string{"Allow", "Content-Type", "Www-Authenticate", "Retry-After", "Cache-Control"}
	callers := []struct {
		name string
		c    *client
		hdr  map[string]string
	}{
		{"owner", owner, nil},
		{"anon", anon, nil},
		{"guest", anon, map[string]string{"Cookie": "mnema_session=" + a.sessionToken(guest)}},
	}
	for _, who := range callers {
		for _, pair := range pairs {
			for _, method := range methods {
				got := who.c.do(method, pair[0], nil, who.hdr)
				want := who.c.do(method, pair[1], nil, who.hdr)
				if got.status != want.status || !bytes.Equal(got.body, want.body) {
					t.Errorf("%s %s %s: got %d %s, unknown %d %s", who.name, method, pair[0], got.status, got.body, want.status, want.body)
				}
				for _, h := range headers {
					if got.header.Get(h) != want.header.Get(h) {
						t.Errorf("%s %s %s header %s: got %q, unknown %q", who.name, method, pair[0], h, got.header.Get(h), want.header.Get(h))
					}
				}
			}
		}
	}
	// CSRF still runs before routing: PUT without Origin stays 403 on both.
	for _, pair := range pairs {
		got := owner.do(http.MethodPut, pair[0], nil, map[string]string{"Origin": ""})
		want := owner.do(http.MethodPut, pair[1], nil, map[string]string{"Origin": ""})
		if got.status != http.StatusForbidden || got.status != want.status || !bytes.Equal(got.body, want.body) {
			t.Errorf("no-origin PUT %s: got %d %s, unknown %d %s", pair[0], got.status, got.body, want.status, want.body)
		}
	}
	if n := a.countRows(`SELECT COUNT(*) FROM talk_notices`) + a.countRows(`SELECT COUNT(*) FROM talk_notice_prefs`); n != 0 {
		t.Fatalf("%d rows written while shut", n)
	}
	var h Health
	anon.get("/api/health").decode(t, &h)
	if slices.Contains(h.Features, "talks.notice") {
		t.Fatalf("health advertised talks.notice while shut: %v", h.Features)
	}
}

// A member nobody has heard from may be named, and the table says the same as
// the code for a row that leaves the switch out.
func TestAMemberMayBeNamedUntilTheySwitchItOff(t *testing.T) {
	w := newTalkNoticeWorld(t)
	var h Health
	w.a.anon().get("/api/health").decode(t, &h)
	if !slices.Contains(h.Features, "talks.notice") {
		t.Fatalf("health omitted talks.notice while open: %v", h.Features)
	}
	if got := settingsOf(t, w.alice); !got.MayBeNamed || got.QuietFrom != 1380 || got.QuietTo != 540 || got.Bells == nil || len(got.Bells) != 0 {
		t.Fatalf("a new member: %+v", got)
	}
	w.exec(t, `INSERT INTO talk_notice_prefs (user_id) VALUES ($1)`, w.alice.user.ID)
	if !settingsOf(t, w.alice).MayBeNamed {
		t.Fatal("the column's default is not the one for a member without a row")
	}
	wantStatus(t, "off", w.alice.put("/api/me/talk-notices", map[string]any{"may_be_named": false}), http.StatusNoContent)
	if settingsOf(t, w.alice).MayBeNamed || !settingsOf(t, w.owner).MayBeNamed {
		t.Fatal("the switch is each member's own")
	}
	wantStatus(t, "nothing said", w.alice.put("/api/me/talk-notices", map[string]any{}), http.StatusBadRequest)
	wantStatus(t, "only quiet_from", w.alice.put("/api/me/talk-notices", map[string]any{"quiet_from": 1320}), http.StatusBadRequest)
	wantStatus(t, "out of range quiet", w.alice.put("/api/me/talk-notices", map[string]any{"quiet_from": 1440, "quiet_to": 540}), http.StatusBadRequest)
	wantStatus(t, "empty zone", w.alice.put("/api/me/talk-notices", map[string]any{"quiet_from": 1320, "quiet_to": 480, "time_zone": ""}), http.StatusBadRequest)
	wantStatus(t, "bad zone", w.alice.put("/api/me/talk-notices", map[string]any{"quiet_from": 1320, "quiet_to": 480, "time_zone": "Mars/Olympus"}), http.StatusBadRequest)
	wantStatus(t, "unknown field", w.alice.put("/api/me/talk-notices", map[string]any{"may_be_named": true, "extra": 1}), http.StatusBadRequest)
	if settingsOf(t, w.alice).MayBeNamed {
		t.Fatal("an empty request changed the switch")
	}
	wantStatus(t, "quiet hours", w.alice.put("/api/me/talk-notices", map[string]any{"quiet_from": 1320, "quiet_to": 480, "time_zone": "Europe/Berlin"}), http.StatusNoContent)
	if got := settingsOf(t, w.alice); got.MayBeNamed || got.QuietFrom != 1320 || got.QuietTo != 480 {
		t.Fatalf("after quiet update: %+v", got)
	}
	// Turning a bell on must not flip may_be_named back on or reset quiet hours;
	// flipping the switch must not erase the saved time zone or quiet hours.
	talk := w.talk("lounge")
	wantStatus(t, "ring while off", ring(w.alice, talk, "Europe/Berlin"), http.StatusNoContent)
	if got := settingsOf(t, w.alice); got.MayBeNamed || got.QuietFrom != 1320 || got.QuietTo != 480 {
		t.Fatalf("ringing a bell changed prefs: %+v", got)
	}
	wantStatus(t, "back on", w.alice.put("/api/me/talk-notices", map[string]any{"may_be_named": true}), http.StatusNoContent)
	if n := w.a.countRows(`SELECT COUNT(*) FROM talk_notice_prefs WHERE user_id = $1 AND may_be_named AND time_zone = 'Europe/Berlin' AND quiet_from = 1320 AND quiet_to = 480`, w.alice.user.ID); n != 1 {
		t.Fatal("changing may_be_named erased time_zone or quiet hours")
	}
}

func TestABellKeepsWhenTheMemberWasLastTold(t *testing.T) {
	w := newTalkNoticeWorld(t)
	talk := w.talk("lounge")
	wantStatus(t, "ring", ring(w.alice, talk, "Europe/Berlin"), http.StatusNoContent)
	wantStatus(t, "ring again", ring(w.alice, talk, "America/Lima"), http.StatusNoContent)
	if got := settingsOf(t, w.alice).Bells; !slices.Equal(got, []uuid.UUID{talk}) {
		t.Fatalf("bells: %v", got)
	}
	w.exec(t, `UPDATE talk_notices SET told_at = NOW()`)
	wantStatus(t, "silence", silence(w.alice, talk), http.StatusNoContent)
	wantStatus(t, "silence again", silence(w.alice, talk), http.StatusNoContent)
	if got := settingsOf(t, w.alice).Bells; len(got) != 0 {
		t.Fatalf("bells after silence: %v", got)
	}
	wantStatus(t, "ring", ring(w.alice, talk, "UTC"), http.StatusNoContent)
	if n := w.a.countRows(`SELECT COUNT(*) FROM talk_notices WHERE bell AND told_at IS NOT NULL`); n != 1 {
		t.Fatal("switching the bell off and on forgot when the member was told")
	}
	if n := w.a.countRows(`SELECT COUNT(*) FROM talk_notice_prefs WHERE time_zone = 'UTC' AND quiet_from = 1380 AND quiet_to = 540`); n != 1 {
		t.Fatal("the zone of the last bell, or the quiet hours, are not kept")
	}
}

func TestABellNeedsAZoneTheServerKnows(t *testing.T) {
	w := newTalkNoticeWorld(t)
	talk := w.talk("lounge")
	for _, zone := range []string{"", "Local", "Mars/Olympus", "../etc/passwd", strings.Repeat("a", 100)} {
		wantStatus(t, "zone "+zone, ring(w.alice, talk, zone), http.StatusBadRequest)
	}
	if n := w.a.countRows(`SELECT COUNT(*) FROM talk_notices`); n != 0 {
		t.Fatalf("%d bells kept", n)
	}
}

func TestOnlyATalkTheMemberCanJoinHasABell(t *testing.T) {
	w := newTalkNoticeWorld(t)
	hidden, locked, lobby := w.talk("backroom"), w.talk("stage-door"), w.talk("lobby")
	text := w.a.createChannel(w.owner, "general", "text")
	temporary := w.talk("temporary")
	w.exec(t, `UPDATE channels SET is_lobby = TRUE WHERE id = $1`, lobby)
	w.exec(t, `UPDATE channels SET is_temp = TRUE, lobby_id = $2 WHERE id = $1`, temporary, lobby)
	everyone := everyoneID(t, w.owner)
	wantStatus(t, "hide", putOverwrites(w.owner, "channels", hidden, overwrite("role", everyone, 0, perm.ViewChannel)), http.StatusNoContent)
	wantStatus(t, "lock", putOverwrites(w.owner, "channels", locked, overwrite("role", everyone, 0, perm.Connect)), http.StatusNoContent)

	unknown := uuid.New()
	for what, ch := range map[string]uuid.UUID{"hidden": hidden, "unknown": unknown, "text": text, "temporary": temporary} {
		wantStatus(t, what, ring(w.alice, ch, "UTC"), http.StatusNotFound)
		wantStatus(t, what+" off", silence(w.alice, ch), http.StatusNotFound)
	}
	// A hidden Talk answers in the same bytes as an unknown id, even on invalid input.
	if h, u := ring(w.alice, hidden, "not-a-zone"), ring(w.alice, unknown, "not-a-zone"); h.status != u.status || !bytes.Equal(h.body, u.body) {
		t.Fatalf("hidden %d %s != unknown %d %s", h.status, h.body, u.status, u.body)
	}
	if h, u := silence(w.alice, hidden), silence(w.alice, unknown); h.status != u.status || !bytes.Equal(h.body, u.body) {
		t.Fatalf("silence hidden %d %s != unknown %d %s", h.status, h.body, u.status, u.body)
	}
	// A member who loses Connect while keeping ViewChannel cannot ring again,
	// but can still turn an existing bell off.
	wantStatus(t, "no right to connect", ring(w.alice, locked, "UTC"), http.StatusForbidden)
	wantStatus(t, "silence without connect", silence(w.alice, locked), http.StatusNoContent)
	wantStatus(t, "a lobby", ring(w.alice, lobby, "UTC"), http.StatusNoContent)

	// A conversation's Talk is nobody's to bell, its members included.
	bob := w.a.register(w.owner, "bobby")
	res := w.alice.startDM(bob)
	var dm struct {
		ID uuid.UUID `json:"id"`
	}
	res.decode(t, &dm)
	res = w.alice.post("/api/dms/"+dm.ID.String()+"/talk", nil)
	wantStatus(t, "start a Talk", res, http.StatusCreated)
	var call talks.StartTalkResponse
	res.decode(t, &call)
	wantStatus(t, "a conversation's Talk", ring(w.alice, call.ChannelID, "UTC"), http.StatusNotFound)
}

func TestAMemberHasAtMostTwentyBellsTheyCanSee(t *testing.T) {
	w := newTalkNoticeWorld(t)
	talks := make([]uuid.UUID, 23)
	for i := range talks {
		talks[i] = w.talk("talk-" + string(rune('a'+i)))
	}
	for _, talk := range talks[:19] {
		wantStatus(t, "ring", ring(w.alice, talk, "UTC"), http.StatusNoContent)
	}
	// Several at once: one place is left, and one of them gets it.
	var wg sync.WaitGroup
	got := make(chan int, 4)
	for _, talk := range talks[19:] {
		wg.Go(func() { got <- ring(w.alice, talk, "UTC").status })
	}
	wg.Wait()
	close(got)
	codes := map[int]int{}
	for code := range got {
		codes[code]++
	}
	if codes[http.StatusNoContent] != 1 || codes[http.StatusConflict] != 3 {
		t.Fatalf("answers: %v", codes)
	}
	if n := len(settingsOf(t, w.alice).Bells); n != 20 {
		t.Fatalf("%d bells", n)
	}
	wantStatus(t, "one of the twenty again", ring(w.alice, talks[0], "UTC"), http.StatusNoContent)

	// A Talk that is hidden from them now is not listed and holds no place.
	wantStatus(t, "hide", putOverwrites(w.owner, "channels", talks[0], overwrite("role", everyoneID(t, w.owner), 0, perm.ViewChannel)), http.StatusNoContent)
	if got := settingsOf(t, w.alice).Bells; len(got) != 19 || slices.Contains(got, talks[0]) {
		t.Fatalf("bells after hiding: %d", len(got))
	}
	next := w.talk("one-more")
	wantStatus(t, "its place", ring(w.alice, next, "UTC"), http.StatusNoContent)
}

func TestTalkNoticeDataIsExportedAndErased(t *testing.T) {
	w := newTalkNoticeWorld(t)
	alpha, hidden, zulu := w.talk("alpha"), w.talk("middle"), w.talk("zulu")
	wantStatus(t, "ring alpha", ring(w.alice, alpha, "Europe/Berlin"), http.StatusNoContent)
	wantStatus(t, "ring hidden", ring(w.alice, hidden, "Europe/Berlin"), http.StatusNoContent)
	wantStatus(t, "ring zulu", ring(w.alice, zulu, "Europe/Berlin"), http.StatusNoContent)
	wantStatus(t, "ring owner", ring(w.owner, alpha, "UTC"), http.StatusNoContent)
	wantStatus(t, "hide", putOverwrites(w.owner, "channels", hidden, overwrite("role", everyoneID(t, w.owner), 0, perm.ViewChannel)), http.StatusNoContent)

	// A member who never touched Talk notices gets null settings and an empty list.
	bob := w.a.register(w.owner, "bobby")
	wantStatus(t, "bob export", w.a.requestExport(bob, "member-password-123", ""), http.StatusAccepted)
	w.a.waitForExport(bob)
	var untouched struct {
		Settings *struct{} `json:"settings"`
		Talks    []any     `json:"talks"`
	}
	bobFile := unzipAll(t, bob.get("/api/users/me/export/download").body)["talk_notices.json"]
	if err := json.Unmarshal([]byte(bobFile), &untouched); err != nil || untouched.Settings != nil || untouched.Talks == nil || len(untouched.Talks) != 0 {
		t.Fatalf("untouched member export: %s", bobFile)
	}

	exportFile := func() string {
		wantStatus(t, "request", w.a.requestExport(w.alice, "member-password-123", ""), http.StatusAccepted)
		w.a.waitForExport(w.alice)
		return unzipAll(t, w.alice.get("/api/users/me/export/download").body)["talk_notices.json"]
	}
	file := exportFile()
	var got struct {
		Settings struct {
			TimeZone string `json:"time_zone"`
		} `json:"settings"`
		Talks []struct {
			Name *string `json:"channel_name"`
			Bell bool    `json:"bell"`
		} `json:"talks"`
	}
	if err := json.Unmarshal([]byte(file), &got); err != nil {
		t.Fatalf("%v: %s", err, file)
	}
	if got.Settings.TimeZone != "Europe/Berlin" || len(got.Talks) != 2 || strings.Contains(file, "middle") || strings.Contains(file, `"channel_name": null`) || !strings.Contains(file, "alpha") || !strings.Contains(file, "zulu") {
		t.Fatalf("export: %s", file)
	}
	// Renaming the hidden Talk must not change the export (including row order).
	w.exec(t, `UPDATE channels SET name = 'aardvark' WHERE id = $1`, hidden)
	w.exec(t, `DELETE FROM data_exports WHERE user_id = $1`, w.alice.user.ID)
	if after := exportFile(); after != file {
		t.Fatalf("renaming a hidden Talk changed the export:\nbefore: %s\nafter:  %s", file, after)
	}

	wantStatus(t, "erase", w.alice.post("/api/users/me/delete", map[string]any{"current_password": "member-password-123"}), http.StatusNoContent)
	for _, table := range []string{"talk_notices", "talk_notice_prefs"} {
		if n := w.a.countRows(`SELECT COUNT(*) FROM `+table+` WHERE user_id = $1`, w.alice.user.ID); n != 0 {
			t.Errorf("%s: %d rows of the erased member", table, n)
		}
	}
	if n := w.a.countRows(`SELECT COUNT(*) FROM talk_notices`); n != 1 {
		t.Errorf("another member's bell went too: %d left", n)
	}
	if _, err := w.a.db.Exec(context.Background(), `INSERT INTO talk_notices (user_id, channel_id, bell) VALUES ($1, $2, TRUE)`, w.alice.user.ID, alpha); err == nil {
		t.Error("erased_person_guard allowed a row in talk_notices for an erased account")
	}
	if _, err := w.a.db.Exec(context.Background(), `INSERT INTO talk_notice_prefs (user_id, may_be_named) VALUES ($1, FALSE)`, w.alice.user.ID); err == nil {
		t.Error("erased_person_guard allowed a row in talk_notice_prefs for an erased account")
	}
}

func TestGuestsAndBotsCannotUseTalkNoticeRoutes(t *testing.T) {
	w := newTalkNoticeWorld(t)
	talk := w.talk("lounge")
	guestID := w.a.newGuest(w.owner)
	b := createBot(t, w.owner, "helper")
	tok := issueToken(t, w.owner, b.ID, nil)

	callers := map[string]map[string]string{
		"guest session": {"Cookie": "mnema_session=" + w.a.sessionToken(guestID)},
		"guest cookie":  {"Cookie": "mnema_guest=" + w.a.sessionToken(guestID)},
		"bot session":   {"Cookie": "mnema_session=" + w.a.sessionToken(b.UserID)},
		"bot token":     {"Authorization": "Bot " + tok.Secret},
	}
	reqs := []struct {
		method, path string
		body         any
	}{
		{http.MethodGet, "/api/me/talk-notices", nil},
		{http.MethodPut, "/api/me/talk-notices", map[string]any{"may_be_named": false}},
		{http.MethodPut, "/api/channels/" + talk.String() + "/talk-notice", map[string]any{"time_zone": "UTC"}},
		{http.MethodDelete, "/api/channels/" + talk.String() + "/talk-notice", nil},
	}
	anon := w.a.anon()
	for who, hdr := range callers {
		for _, req := range reqs {
			res := anon.do(req.method, req.path, req.body, hdr)
			wantStatus(t, who+" "+req.method+" "+req.path, res, http.StatusUnauthorized)
		}
	}
	if n := w.a.countRows(`SELECT COUNT(*) FROM talk_notices`) + w.a.countRows(`SELECT COUNT(*) FROM talk_notice_prefs`); n != 0 {
		t.Fatalf("%d rows written by guest or bot", n)
	}
}

func TestChangesOfTheTalkBellsAreLimited(t *testing.T) {
	w := newTalkNoticeWorld(t)
	for range talknotice.ChangesPerMinute {
		wantStatus(t, "change", w.alice.put("/api/me/talk-notices", map[string]any{"may_be_named": true}), http.StatusNoContent)
	}
	wantStatus(t, "one more", w.alice.put("/api/me/talk-notices", map[string]any{"may_be_named": false}), http.StatusTooManyRequests)
}

func TestTalkNoticeWatcherWiredToHub(t *testing.T) {
	a := newApp(t, false)
	owner := a.seedAdmin()
	alice := a.register(owner, "alice")
	talk := a.createChannel(owner, "lounge", "voice")

	ws := alice.dialLiveWS(a.srv.URL)
	resumed := voiceJoin(talk)
	resumed["resume"] = true

	// While shut, a real WebSocket join writes nothing to talk_occupied.
	ws.send("voice_join", resumed)
	if _, ok := ws.expect("voice_state_update", soon); !ok {
		t.Fatal("missing voice_state_update for join while shut")
	}
	ws.send("voice_leave", map[string]any{"channel_id": talk})
	if _, ok := ws.expect("voice_state_update", soon); !ok {
		t.Fatal("missing voice_state_update for leave while shut")
	}
	if n := a.countRows(`SELECT COUNT(*) FROM talk_occupied`); n != 0 {
		t.Fatalf("%d talk_occupied rows while shut", n)
	}

	// Once open, Hub.Presence forwards the resumed join to Watcher.Run, which
	// records talk_occupied.
	ws.send("voice_join", resumed)
	if _, ok := ws.expect("voice_state_update", soon); !ok {
		t.Fatal("missing voice_state_update for join while open")
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if a.countRows(`SELECT COUNT(*) FROM talk_occupied WHERE channel_id = $1`, talk) == 1 {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatal("Hub.Presence did not record talk_occupied via the watcher")
}

// End-to-end through the real push.Service and HTTP push endpoint: nobody is
// told about somebody who switched it off, about a Talk they may not see, about
// a guest, or by the push of an account that signed out; a signed-in member
// with the bell on receives the push.
func TestTalkNoticePushRespectsSwitchHiddenGuestAndSignOut(t *testing.T) {
	fake := newFakePushService(t)
	a := newAppWithDeps(t, true, nil, func(d *Deps) { d.PushClient = fake })
	owner := a.seedAdmin()
	anna := a.register(owner, "anna")
	ben := a.register(owner, "ben")
	signedOut := a.register(owner, "signedout")
	guestID := a.newGuest(owner)

	openTalk := a.createChannel(owner, "lounge", "voice")
	hiddenTalk := a.createChannel(owner, "secret", "voice")
	wantStatus(t, "sub ben", ben.post("/api/push/subscriptions", subscription(t, "/ben-phone")), http.StatusCreated)
	wantStatus(t, "sub out", signedOut.post("/api/push/subscriptions", subscription(t, "/out-phone")), http.StatusCreated)
	for _, c := range []*client{ben, signedOut} {
		wantStatus(t, "ring open", ring(c, openTalk, "Europe/Berlin"), http.StatusNoContent)
		wantStatus(t, "ring hidden", ring(c, hiddenTalk, "Europe/Berlin"), http.StatusNoContent)
	}
	// Make quiet hours off on both recipients so this test runs at any hour of the day.
	if _, err := a.db.Exec(context.Background(), `UPDATE talk_notice_prefs SET quiet_from = 0, quiet_to = 0`); err != nil {
		t.Fatal(err)
	}
	// Hide hiddenTalk from @everyone, and sign signedOut out.
	wantStatus(t, "hide", putOverwrites(owner, "channels", hiddenTalk, overwrite("role", everyoneID(t, owner), 0, perm.ViewChannel)), http.StatusNoContent)
	wantStatus(t, "logout", signedOut.post("/api/auth/logout", nil), http.StatusNoContent)

	sender := talknotice.NewSender(&talknotice.Sender{
		DB: a.db, Perms: a.router.Hub.Perms, Push: a.router.Push,
		VoiceMembers: a.router.Hub.VoiceMembers,
		InAnyTalk:    func(u uuid.UUID) bool { return len(a.router.Hub.VoiceChannels(u)) > 0 },
	})
	ctx := context.Background()

	// 1. Anna switches may_be_named off -> zero pushes.
	wantStatus(t, "switch off", anna.put("/api/me/talk-notices", map[string]any{"may_be_named": false}), http.StatusNoContent)
	sender.Enqueue(ctx, talknotice.Waiting{ChannelID: openTalk, StarterID: anna.user.ID, Members: []uuid.UUID{anna.user.ID}})
	sender.Step(ctx)

	// 2. Guest waiting -> zero pushes.
	sender.Enqueue(ctx, talknotice.Waiting{ChannelID: openTalk, StarterID: guestID, Members: []uuid.UUID{guestID}})
	sender.Step(ctx)

	// 3. Hidden Talk -> zero pushes to Ben (cannot see it).
	wantStatus(t, "switch on", anna.put("/api/me/talk-notices", map[string]any{"may_be_named": true}), http.StatusNoContent)
	sender.Enqueue(ctx, talknotice.Waiting{ChannelID: hiddenTalk, StarterID: anna.user.ID, Members: []uuid.UUID{anna.user.ID}})
	sender.Step(ctx)
	time.Sleep(150 * time.Millisecond)
	if got := fake.received(); len(got) != 0 {
		t.Fatalf("unexpected pushes for switch-off/guest/hidden: %d", len(got))
	}

	// 4. Open Talk with Anna waiting -> Ben receives 1 push, signedOut receives 0.
	sender.Enqueue(ctx, talknotice.Waiting{ChannelID: openTalk, StarterID: anna.user.ID, Members: []uuid.UUID{anna.user.ID}})
	sender.Step(ctx)
	waitFor(t, "push for Ben", func() bool { return len(fake.received()) == 1 })
	time.Sleep(150 * time.Millisecond)
	got := fake.received()
	if len(got) != 1 || got[0] != "/ben-phone" {
		t.Fatalf("expected only /ben-phone push, got %+v", got)
	}
}
