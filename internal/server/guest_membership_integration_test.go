//go:build integration

package server

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/config"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/guest"
)

// The whole way: a guest in a Talk asks, a member takes them in, the guest
// signs up in the same browser and is a member there, with the cookie of one.
func TestAGuestInATalkBecomesAMember(t *testing.T) {
	openEverything(t)
	a := newApp(t, true)
	owner := a.seedAdmin()
	anna := a.quickMember(owner, "anna")
	talk := a.createChannel(owner, "lounge", "voice")
	l := makeGuestLink(t, owner, map[string]any{"channel_id": talk})
	seated := owner.seat(talk)
	max, me := comeIn(t, a, l.Code, "Max")
	if me.Membership != "none" {
		t.Errorf("before asking: %q", me.Membership)
	}
	page := max.hopIn()
	form := map[string]any{"username": "maxm", "password": "a long enough password"}
	route := "/api/guests/" + me.ID.String() + "/membership"

	wantStatus(t, "taking in unasked", anna.put(route, nil), http.StatusConflict)
	wantStatus(t, "ask", max.post("/api/guest/membership", nil), http.StatusNoContent)
	wantStatus(t, "asking gives nothing", max.post("/api/guest/signup", form), http.StatusForbidden)
	wantStatus(t, "a guest takes themselves in", max.put(route, nil), http.StatusUnauthorized)
	var window guest.Membership
	res := anna.get(route)
	wantStatus(t, "the window", res, http.StatusOK)
	res.decode(t, &window)
	if window.Name != "Max" || window.AskedAt == nil || window.Place.Name != "lounge" || len(window.Sees) == 0 {
		t.Errorf("the window: %+v", window)
	}
	wantStatus(t, "take in", anna.put(route, nil), http.StatusNoContent)
	res = max.get("/api/guest/me")
	res.decode(t, &me)
	if me.Membership != "allowed" {
		t.Errorf("once allowed: %q", me.Membership)
	}

	res = max.post("/api/guest/signup", form)
	wantStatus(t, "sign up", res, http.StatusCreated)
	var envelope auth.UserEnvelope
	res.decode(t, &envelope)
	if u := envelope.User; u.ID != me.ID || u.Username != "maxm" || u.DisplayName != "Max" || u.IsGuest {
		t.Errorf("the new member: %+v", u)
	}
	asMember := max.dialLiveWS(a.origin())
	wantStatus(t, "the members' door", max.get("/api/auth/me"), http.StatusOK)
	wantStatus(t, "the guests' door", max.get("/api/guest/me"), http.StatusUnauthorized)
	wantStatus(t, "signing up twice", max.post("/api/guest/signup", form), http.StatusUnauthorized)
	page.until(`"ended":"` + wire.GuestSignedUp + `"`)
	if !page.expectClosed(patience) {
		t.Error("the connection of the guest stays open")
	}
	asMember.send(events.ClientPing, map[string]any{"t": 1})
	if _, ok := asMember.expect(events.Pong, patience); !ok {
		t.Error("the new member's connection was closed with the guest's")
	}
	if raw, ok := seated.expect(events.MemberJoined, patience); !ok || !strings.Contains(string(raw), "maxm") {
		t.Errorf("the members heard %s", raw)
	}
	wantStatus(t, "taking it back now", anna.delete(route), http.StatusNotFound)

	profile := func() (u auth.User) {
		t.Helper()
		res := owner.get("/api/users/" + me.ID.String())
		wantStatus(t, "the profile", res, http.StatusOK)
		res.decode(t, &u)
		return u
	}
	if u := profile(); u.TakenInBy == nil || u.TakenInBy.ID != anna.user.ID || u.TakenInBy.DisplayName == "" {
		t.Errorf("taken in by %+v", u.TakenInBy)
	}
	if log := string(owner.get("/api/admin/audit-log").body); !strings.Contains(log, "guest.take_in") || !strings.Contains(log, "guest.sign_up") {
		t.Errorf("the log: %s", log)
	}

	// The one who took them in leaves: the name goes, the member stays.
	wantStatus(t, "erase", a.deleteAccount(anna, memberPassword, ""), http.StatusNoContent)
	if u := profile(); u.TakenInBy != nil || u.Username != "maxm" {
		t.Errorf("after the erasure: %+v", u)
	}
	if n := a.countRows(`SELECT COUNT(*) FROM audit_log WHERE details::text LIKE '%' || $1::text || '%'`, anna.user.ID); n != 0 {
		t.Errorf("%d log entries still name the erased member", n)
	}
}

// A guest is no joiner of a raid; the member they become is one.
func TestAGuestWhoSignsUpCountsForTheRaidRule(t *testing.T) {
	openEverything(t)
	f := newAutomodFixture(t)
	f.addRule(map[string]any{"kind": "raid", "name": "Raid protection", "enabled": true, "action": "flag",
		"config": map[string]any{"joins": 2, "window_seconds": 600, "restrict_seconds": 300}})
	f.a.sql(`UPDATE users SET created_at = NOW() - INTERVAL '1 day'`)
	l := makeGuestLink(t, f.admin, map[string]any{"channel_id": f.general})
	stays := func(name string) (restricted bool) {
		t.Helper()
		c, me := comeIn(t, f.a, l.Code, name)
		wantStatus(t, "ask", c.post("/api/guest/membership", nil), http.StatusNoContent)
		wantStatus(t, "take in", f.admin.put("/api/guests/"+me.ID.String()+"/membership", nil), http.StatusNoContent)
		wantStatus(t, "sign up", c.post("/api/guest/signup", map[string]any{"username": strings.ToLower(name), "password": "a long enough password"}), http.StatusCreated)
		return f.a.countRows(`SELECT COUNT(*) FROM users WHERE id = $1 AND timeout_until > NOW()`, me.ID) == 1
	}
	for _, name := range []string{"Max", "Mia"} {
		if stays(name) {
			t.Errorf("%s is a raid", name)
		}
	}
	if !stays("Ben") {
		t.Error("the third new member does not count")
	}
}

// A moderator takes a guest out of the Talk who may sign up. Their page signs
// up at the first word it hears of it, and right after the moderator's answer:
// both are too late.
func TestAGuestTakenOutOfTheTalkDoesNotBecomeAMember(t *testing.T) {
	openEverything(t)
	a := newAppWith(t, true, func(c *config.Config) { c.TrustedProxies = []string{"127.0.0.1/32"} })
	owner := a.seedAdmin()
	talk := a.createChannel(owner, "lounge", "voice")
	owner.seat(talk)
	var l guest.Link
	for round := range 12 {
		if round%3 == 0 { // a link has only so many joins at once
			l = makeGuestLink(t, owner, map[string]any{"channel_id": talk})
		}
		for end := time.Now().Add(patience); a.countRows(`SELECT COUNT(*) FROM guests WHERE ended_at IS NULL`) != 0; time.Sleep(5 * time.Millisecond) {
			if time.Now().After(end) {
				t.Fatal("the visit before is not stored as over")
			}
		}
		a.sql(`UPDATE guest_links SET ask = FALSE`) // a removal has the link ask
		at := map[string]string{"X-Forwarded-For": fmt.Sprintf("192.0.2.%d", round+1)}
		c := a.anon()
		challenge, solution := solvedFrom(t, c, at)
		var answer guest.CheckAnswer
		c.do(http.MethodPost, "/api/guest/check", map[string]any{"code": l.Code, "challenge": challenge, "solution": solution}, at).decode(t, &answer)
		res := c.do(http.MethodPost, "/api/guest/enter", map[string]any{"ticket": answer.Ticket, "name": "Max"}, at)
		wantStatus(t, "enter", res, http.StatusCreated)
		var me guest.Me
		res.decode(t, &me)
		page := c.hopIn()
		page.send(events.ClientVoiceJoin, voiceJoin(talk))
		page.until("media_room")
		wantStatus(t, "ask", c.post("/api/guest/membership", nil), http.StatusNoContent)
		wantStatus(t, "take in", owner.put("/api/guests/"+me.ID.String()+"/membership", nil), http.StatusNoContent)

		signUp := func(username string) response {
			return c.do(http.MethodPost, "/api/guest/signup", map[string]any{"username": username, "password": "a long enough password"}, at)
		}
		atNotice := make(chan response, 1)
		go func() {
			for ev := range page.events {
				if ev.Type == events.VoiceKicked || ev.Type == events.GuestState { // not voice_state_update: their own join is one
					break
				}
			}
			atNotice <- signUp(fmt.Sprintf("notice%d", round))
		}()
		if res := owner.post("/api/admin/users/"+me.ID.String()+"/kick", map[string]any{}); res.status >= 300 {
			t.Fatalf("take out of the Talk: %d %s", res.status, res.body)
		}
		wantStatus(t, "signing up after the moderator's answer", signUp(fmt.Sprintf("after%d", round)), http.StatusUnauthorized)
		wantStatus(t, "signing up at the notice", <-atNotice, http.StatusUnauthorized)
	}
	if n := a.countRows(`SELECT COUNT(*) FROM users WHERE taken_in_by IS NOT NULL`); n != 0 {
		t.Errorf("%d became members", n)
	}
}
