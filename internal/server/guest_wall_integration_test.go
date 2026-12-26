//go:build integration

package server

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/config"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// The wall around guests (internal/perm/guest.go): people who came in through
// a link have a session, signed like a member's, and no route for members may
// take it. A route that forgets them fails here.

// newGuest puts a guest into an open Talk, through a link of maker's.
func (a *app) newGuest(maker *client) uuid.UUID {
	a.t.Helper()
	ctx := context.Background()
	id := perm.NewGuestID()
	if _, err := a.db.Exec(ctx, `INSERT INTO users (id, username, display_name, password_hash, is_guest) VALUES ($1, 'guest-' || $2, 'Max', '!guest', TRUE)`, id, id.String()[:8]); err != nil {
		a.t.Fatal(err)
	}
	if _, err := a.db.Exec(ctx, `WITH c AS (INSERT INTO channels (name, type) VALUES ('hop-in', 'voice') RETURNING id),
		l AS (INSERT INTO guest_links (code, scope, channel_id, created_by, max_guests, expires_at)
			SELECT 'x7Kp2mQa', 'talk', id, $2, 10, NOW() + INTERVAL '1 hour' FROM c RETURNING id)
		INSERT INTO guests (user_id, link_id) SELECT $1, id FROM l`, id, maker.user.ID); err != nil {
		a.t.Fatal(err)
	}
	return id
}

// sessionToken is a session of the user's as the server signs it.
func (a *app) sessionToken(id uuid.UUID) string {
	a.t.Helper()
	token, err := auth.IssueToken(id, 0, "integration-test-secret-integration-test", time.Hour)
	if err != nil {
		a.t.Fatal(err)
	}
	return token
}

func TestAGuestsSessionOpensNoRouteForMembers(t *testing.T) {
	defer perm.OpenGuestsForTests(perm.GuestsOpen{Talk: true, Chat: true, Post: true, Hidden: true})()
	a := newAppWith(t, true, func(c *config.Config) { c.TrustedProxies = []string{"127.0.0.1/32"} })
	admin := a.seedAdmin()
	guest := a.newGuest(admin)
	cookies := map[string][]string{
		"the guest cookie":    {"mnema_guest"},
		"the members' cookie": {"mnema_session"},
		"both cookies":        {"mnema_guest", "mnema_session"},
	}
	// Each request comes from an address of its own, so no limit per address
	// answers in place of the route, and with a token of its own, because the
	// walk passes the sign-out.
	n := 0
	ask := func(r apiRoute, path string, cookies []string) response {
		n++
		hdr := map[string]string{"X-Forwarded-For": fmt.Sprintf("10.%d.%d.%d", n>>16, n>>8&255, n&255)}
		for _, name := range cookies {
			hdr["Cookie"] += name + "=" + a.sessionToken(guest) + "; "
		}
		return a.anon().do(r.method, path, r.body(), hdr)
	}
	routes := append(apiRoutes(t, a), apiRoute{http.MethodGet, "/api/ws"})
	for _, r := range routes {
		if strings.HasPrefix(r.pattern, "/api/guest/") {
			continue // their own door: TestNoSessionOpensTheOtherDoor
		}
		path := routeSample(r.pattern)
		want := ask(r, path, nil)
		for name, names := range cookies {
			got := ask(r, path, names)
			if got.status != want.status || string(got.body) != string(want.body) {
				t.Errorf("%s with a guest's session in %s: %d %s, without a session %d %s", r, name, got.status, got.body, want.status, want.body)
			}
		}
	}
	// Control: the token is good. The day the guest is a member it opens the door.
	if _, err := a.db.Exec(context.Background(), `UPDATE users SET is_guest = FALSE WHERE id = $1`, guest); err != nil {
		t.Fatal(err)
	}
	if res := ask(apiRoute{http.MethodGet, ""}, "/api/auth/me", cookies["the members' cookie"]); res.status != http.StatusOK {
		t.Fatalf("control: the same token as a member's: %d %s", res.status, res.body)
	}
}

func TestAGuestHasNoSignInAndGetsNone(t *testing.T) {
	a := newApp(t, false)
	admin := a.seedAdmin()
	guest := a.newGuest(admin)
	path := "/api/admin/users/" + guest.String()
	chosen := ownerConfirm()
	chosen["password"] = "a-long-enough-password"
	for _, res := range []response{
		admin.post(path+"/password-reset", ownerConfirm()),
		admin.post(path+"/password", chosen),
	} {
		if res.status != http.StatusNotFound {
			t.Errorf("giving a guest a password: %d %s, want 404", res.status, res.body)
		}
	}
	if n := a.countRows(`SELECT COUNT(*) FROM users WHERE id = $1 AND password_hash = '!guest' AND token_version = 0`, guest); n != 1 {
		t.Error("the guest's account was changed")
	}
	if alive, err := (&auth.Sessions{DB: a.db}).SessionAlive(context.Background(), guest, uuid.NewString(), 0); err != nil || alive {
		t.Errorf("the relay takes a guest's session for a member's: %v %v", alive, err)
	}
	expired, err := auth.IssueToken(guest, 0, "integration-test-secret-integration-test", -time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	res := a.anon().do(http.MethodGet, "/api/auth/me", nil, map[string]string{"Cookie": "mnema_session=" + expired})
	if state := res.header.Get("Mnema-Session-State"); res.status != http.StatusUnauthorized || state != "" {
		t.Errorf("a guest's expired session: %d, state %q; want 401 without a state, like an unknown one", res.status, state)
	}
}
