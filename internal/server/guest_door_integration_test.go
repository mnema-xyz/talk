//go:build integration

package server

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/config"
	"github.com/mnema-xyz/talk/v4/internal/guest"
	"github.com/mnema-xyz/talk/v4/internal/metrics"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/turnrelay"
)

func openEverything(t *testing.T) {
	t.Helper()
	t.Cleanup(perm.OpenGuestsForTests(perm.GuestsOpen{Talk: true, Chat: true, Post: true, Hidden: true}))
	t.Cleanup(core.SetRoundsForTests(true))
	t.Cleanup(core.SetVoiceMessagesForTests(true))
}

// solved is a solved challenge, worked out as the documentation of the route
// says it, without the server's own code.
func solved(t *testing.T, c *client) (string, []uint32) { return solvedFrom(t, c, nil) }

func solvedFrom(t *testing.T, c *client, hdr map[string]string) (string, []uint32) {
	t.Helper()
	res := c.do(http.MethodPost, "/api/guest/challenge", nil, hdr)
	wantStatus(t, "challenge", res, http.StatusOK)
	var ch guest.Challenge
	res.decode(t, &ch)
	out := make([]uint32, ch.Tasks)
	for task := range out {
		for {
			sum := sha256.Sum256(binary.BigEndian.AppendUint32(append([]byte(ch.Challenge), byte(task)), out[task]))
			if binary.BigEndian.Uint32(sum[:4])>>(32-ch.Bits) == 0 {
				break
			}
			out[task]++
		}
	}
	return ch.Challenge, out
}

func checkCode(t *testing.T, c *client, code string) response {
	t.Helper()
	challenge, solution := solved(t, c)
	return c.post("/api/guest/check", map[string]any{"code": code, "challenge": challenge, "solution": solution})
}

func makeGuestLink(t *testing.T, c *client, body map[string]any) guest.Link {
	t.Helper()
	res := c.post(guestLinks, body)
	wantStatus(t, "make a guest link", res, http.StatusCreated)
	var l guest.Link
	res.decode(t, &l)
	return l
}

// comeIn goes the whole way through the door.
func comeIn(t *testing.T, a *app, code, name string) (*client, guest.Me) {
	t.Helper()
	c := a.anon()
	res := checkCode(t, c, code)
	wantStatus(t, "check", res, http.StatusOK)
	var answer guest.CheckAnswer
	res.decode(t, &answer)
	if !answer.Valid || answer.State != "open" {
		t.Fatalf("the code opens nothing: %s", res.body)
	}
	res = c.post("/api/guest/enter", map[string]any{"ticket": answer.Ticket, "name": name})
	wantStatus(t, "enter", res, http.StatusCreated)
	var me guest.Me
	res.decode(t, &me)
	return c, me
}

func TestAStrangerComesInLooksAroundAndLeaves(t *testing.T) {
	openEverything(t)
	a := newApp(t, false)
	owner := a.seedAdmin()
	chat := a.createChannel(owner, "general", "text")
	l := makeGuestLink(t, owner, map[string]any{"channel_id": chat})
	max, me := comeIn(t, a, l.Code, "Max")
	if me.Name != "Max" || me.Place != (guest.Place{Scope: perm.GuestChat, Name: "general"}) || me.ChannelID != chat || !me.CanWrite || !me.CanReact || me.CanSpeak {
		t.Fatalf("the visit: %+v", me)
	}
	if d := me.EndsAt.Sub(me.EnteredAt).Hours(); d != 12 {
		t.Errorf("the visit lasts %v hours", d)
	}
	var again guest.Me
	res := max.get("/api/guest/me")
	wantStatus(t, "me", res, http.StatusOK)
	res.decode(t, &again)
	if again != me {
		t.Errorf("asked again: %+v, want %+v", again, me)
	}
	wantStatus(t, "leave", max.post("/api/guest/leave", nil), http.StatusNoContent)
	wantStatus(t, "after leaving", max.get("/api/guest/me"), http.StatusUnauthorized)
}

// The cookie does not say who somebody is: both kinds of sessions are signed
// with one key, and each door asks the account.
func TestNoSessionOpensTheOtherDoor(t *testing.T) {
	openEverything(t)
	a := newApp(t, false)
	owner := a.seedAdmin()
	id := a.newGuest(owner)
	a.router.Hub.Perms.Invalidate() // newGuest wrote past the server
	with := func(cookie string, id uuid.UUID) map[string]string {
		return map[string]string{"Cookie": cookie + "=" + a.sessionToken(id)}
	}
	wantStatus(t, "control: a guest in the guest cookie", a.anon().do(http.MethodGet, "/api/guest/me", nil, with("mnema_guest", id)), http.StatusOK)
	n := 0
	for _, r := range apiRoutes(t, a) {
		if !strings.HasPrefix(r.pattern, "/api/guest/") || publicRoutes[r.String()] {
			continue
		}
		n++
		for who, hdr := range map[string]map[string]string{
			"nobody": nil, "a member in the guest cookie": with("mnema_guest", owner.user.ID),
			"a member": with("mnema_session", owner.user.ID), "a guest in the members' cookie": with("mnema_session", id),
		} {
			if res := a.anon().do(r.method, routeSample(r.pattern), r.body(), hdr); res.status != http.StatusUnauthorized {
				t.Errorf("%s for %s: %d %s, want 401", r, who, res.status, res.body)
			}
		}
	}
	if n < 10 {
		t.Fatalf("only %d routes behind the guests' door were found", n)
	}
	a.runSQL(`UPDATE users SET token_version = 1 WHERE id = $1`, id)
	wantStatus(t, "an older token version", a.anon().do(http.MethodGet, "/api/guest/me", nil, with("mnema_guest", id)), http.StatusUnauthorized)
}

func TestTheDoorRefusesWithoutProofAndTellsNothing(t *testing.T) {
	openEverything(t)
	a := newApp(t, false)
	owner := a.seedAdmin()
	l := makeGuestLink(t, owner, map[string]any{"channel_id": a.createChannel(owner, "general", "text")})
	c := a.anon()
	challenge, solution := solved(t, c)
	body := map[string]any{"code": l.Code, "challenge": challenge, "solution": solution[1:]}
	wantStatus(t, "a right code without a proof", c.post("/api/guest/check", body), http.StatusBadRequest)
	body["solution"] = solution
	wantStatus(t, "solved", c.post("/api/guest/check", body), http.StatusOK)
	wantStatus(t, "the same proof again", c.post("/api/guest/check", body), http.StatusBadRequest)
	wantStatus(t, "a ticket nobody gave", c.post("/api/guest/enter", map[string]any{"ticket": "x", "name": "Max"}), http.StatusBadRequest)

	var answer guest.CheckAnswer
	checkCode(t, owner, l.Code).decode(t, &answer)
	wantStatus(t, "a member", owner.post("/api/guest/enter", map[string]any{"ticket": answer.Ticket, "name": "Owner"}), http.StatusConflict)
}

func TestTenWrongCodesCloseTheDoorForTheirAddress(t *testing.T) {
	openEverything(t)
	a := newAppWithConfig(t, func(c *config.Config) { c.TrustedProxies = []string{"127.0.0.1/32"} })
	owner := a.seedAdmin()
	l := makeGuestLink(t, owner, map[string]any{"channel_id": a.createChannel(owner, "general", "text")})
	c := a.anon()
	ask := func(address, code string) int {
		challenge, solution := solved(t, c)
		return c.do(http.MethodPost, "/api/guest/check", map[string]any{"code": code, "challenge": challenge, "solution": solution},
			map[string]string{"X-Forwarded-For": address}).status
	}
	for i := range 5 { // right ones do not count
		if got := ask("192.0.2.1", l.Code); got != http.StatusOK {
			t.Fatalf("right code %d: %d", i, got)
		}
	}
	for i := range 10 {
		if got := ask("192.0.2.1", "aaaaaaaa"); got != http.StatusOK {
			t.Fatalf("wrong code %d: %d", i, got)
		}
	}
	if got := ask("192.0.2.1", l.Code); got != http.StatusTooManyRequests {
		t.Errorf("a right code after ten wrong ones: %d, want 429", got)
	}
	if got := ask("192.0.2.2", l.Code); got != http.StatusOK {
		t.Errorf("another address: %d", got)
	}
}

// One person can have a whole IPv6 /48, 65,536 networks. The limits count it,
// and what it uses up is not what the others need.
func TestAWholeNetworkDoesNotShutTheDoorForOthers(t *testing.T) {
	openEverything(t)
	a := newAppWithConfig(t, func(c *config.Config) { c.TrustedProxies = []string{"127.0.0.1/32"} })
	owner := a.seedAdmin()
	chat := a.createChannel(owner, "general", "text")
	one, other := makeGuestLink(t, owner, map[string]any{"channel_id": chat}), makeGuestLink(t, owner, map[string]any{"channel_id": chat})
	c := a.anon()
	ask := func(address, code string) response {
		from := map[string]string{"X-Forwarded-For": address}
		challenge, solution := solvedFrom(t, c, from)
		return c.do(http.MethodPost, "/api/guest/check", map[string]any{"code": code, "challenge": challenge, "solution": solution}, from)
	}
	answered := 0
	for i := range 100 {
		if ask(fmt.Sprintf("2001:db8:1:%x::1", i), one.Code).status == http.StatusOK {
			answered++
		}
	}
	if answered != 80 {
		t.Errorf("%d of 100 questions from one /48 with a right code were answered, want 80", answered)
	}
	wrong := 0
	for i := range 60 {
		if ask(fmt.Sprintf("2001:db8:2:%x::1", i), "aaaaaaaa").status == http.StatusOK {
			wrong++
		}
	}
	if wrong != 40 {
		t.Errorf("%d wrong codes from one /48 were answered, want 40", wrong)
	}
	if res := ask("192.0.2.9", other.Code); res.status != http.StatusOK || !strings.Contains(string(res.body), `"valid":true`) {
		t.Errorf("somebody else with a right code: %d %s", res.status, res.body)
	}
}

func TestAnOddCodeIsJustAWrongOne(t *testing.T) {
	openEverything(t)
	a := newApp(t, false)
	owner := a.seedAdmin()
	l := makeGuestLink(t, owner, map[string]any{"channel_id": a.createChannel(owner, "general", "text")})
	for _, code := range []string{"\x00", l.Code + "\x00", l.Code[:4] + "\x00" + l.Code[4:], strings.ToLower(l.Code) + "x", " " + l.Code, "é", strings.Repeat("a", 30000)} {
		res := checkCode(t, a.anon(), code)
		if res.status != http.StatusOK || strings.TrimSpace(string(res.body)) != `{"valid":false}` {
			t.Errorf("%.20q: %d %s", code, res.status, res.body)
		}
	}
}

func TestAGuestOfAChatHasNoUseForARelay(t *testing.T) {
	openEverything(t)
	a := newAppWithConfig(t, func(c *config.Config) { c.WebRTCSTUNURLs = []string{"stun:stun.example.test:3478"} })
	owner := a.seedAdmin()
	max, _ := comeIn(t, a, makeGuestLink(t, owner, map[string]any{"channel_id": a.createChannel(owner, "general", "text")}).Code, "Max")
	wantStatus(t, "relay for a chat", max.get("/api/guest/webrtc/config"), http.StatusNotFound)
}

func TestThePageOfAGuestLinkIsTheSameForEveryCode(t *testing.T) {
	a := newAppWithDeps(t, false, nil, func(d *Deps) {
		d.WebIndex = []byte("<html><head><title>x</title></head><body></body></html>")
	})
	owner := a.seedAdmin()
	page := func(path string) response { return a.anon().get(path) }
	openEverything(t)
	l := makeGuestLink(t, owner, map[string]any{"channel_id": a.createChannel(owner, "secret-plans", "text")})
	right, wrong := page("/j/"+l.Code), page("/j/aaaaaaaa")
	if string(right.body) != string(wrong.body) || string(right.body) != string(page("/j/").body) || len(right.body) == 0 {
		t.Error("the page depends on the code")
	}
	if !strings.Contains(string(right.body), "noindex") || strings.Contains(string(right.body), l.Code) {
		t.Errorf("the page: %s", right.body)
	}
	if n := a.countRows(`SELECT COUNT(*) FROM guests`); n != 0 {
		t.Error("looking at the page took a place")
	}
}

func TestAGuestGetsOnlyTheBuiltInRelayAndOnlyWhileTheyAreThere(t *testing.T) {
	openEverything(t)
	var relay *turnrelay.Server
	a := newAppWithDeps(t, false, func(c *config.Config) {
		c.PublicURL, c.WebRTCBuiltinTURN = "https://talk.example.test", config.BuiltinTURNOn
		c.WebRTCTURNURLs, c.WebRTCTURNSecret = []string{"turn:turn.example.test:3478"}, "external-secret-0123456789"
	}, func(d *Deps) {
		relay = startTestRelay(t, func(uuid.UUID) bool { return true })
		d.TURN = relay
	})
	owner := a.seedAdmin()
	id := a.newGuest(owner)
	a.router.Hub.Perms.Invalidate() // newGuest wrote past the server
	cookie := map[string]string{"Cookie": "__Host-mnema_guest=" + a.sessionToken(id)}
	config := func() []IceServer {
		res := a.anon().do(http.MethodGet, "/api/guest/webrtc/config", nil, cookie)
		wantStatus(t, "relay", res, http.StatusOK)
		var ice ICEConfig
		res.decode(t, &ice)
		return ice.ICEServers
	}
	servers := config()
	if len(servers) != 1 || !strings.HasPrefix(servers[0].URLs[0], "turn:talk.example.test:") {
		t.Fatalf("a guest is given %+v, want the built-in relay alone", servers)
	}
	if err := allocateOn(t, relay, servers[0].Username, servers[0].Credential); err != nil {
		t.Fatalf("the relay refuses a guest: %v", err)
	}
	// Another credential of the same visit, so the relay has no answer cached.
	cookie["Cookie"] = "__Host-mnema_guest=" + a.sessionToken(id)
	later := config()[0]
	var link uuid.UUID
	if err := a.db.QueryRow(context.Background(), `SELECT link_id FROM guests WHERE user_id = $1`, id).Scan(&link); err != nil {
		t.Fatal(err)
	}
	wantStatus(t, "close", owner.delete(guestLinks+"/"+link.String()), http.StatusNoContent)
	if err := allocateOn(t, relay, later.Username, later.Credential); err == nil {
		t.Fatal("the relay still serves a guest whose link was closed")
	}
}

// The operator sees when somebody tries codes, and not which ones.
func TestTheCodesTriedAtTheDoorAreCounted(t *testing.T) {
	openEverything(t)
	a := newApp(t, false)
	owner := a.seedAdmin()
	l := makeGuestLink(t, owner, map[string]any{"channel_id": a.createChannel(owner, "general", "text")})
	before := map[string]uint64{}
	for _, r := range []string{"right", "wrong", "limited"} {
		before[r] = metrics.GuestCodes.With(r).Load()
	}
	c := a.anon()
	wantStatus(t, "a right code", checkCode(t, c, l.Code), http.StatusOK)
	for range 10 {
		wantStatus(t, "a wrong code", checkCode(t, c, "aaaaaaaa"), http.StatusOK)
	}
	wantStatus(t, "one more", checkCode(t, c, l.Code), http.StatusTooManyRequests)
	for r, want := range map[string]uint64{"right": 1, "wrong": 10, "limited": 1} {
		if got := metrics.GuestCodes.With(r).Load() - before[r]; got != want {
			t.Errorf("%s: %d, want %d", r, got, want)
		}
	}
}
