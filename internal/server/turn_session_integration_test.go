//go:build integration

package server

import (
	"net/http"
	"strings"
	"testing"

	"github.com/mnema-xyz/talk/v4/internal/config"
	"github.com/mnema-xyz/talk/v4/internal/turnrelay"
)

// newRelayApp starts the app with the built-in relay wired by the router.
func newRelayApp(t *testing.T) (*app, *turnrelay.Server) {
	t.Helper()
	var relay *turnrelay.Server
	a := newAppWithDeps(t, false, func(c *config.Config) {
		c.WebRTCBuiltinTURN = config.BuiltinTURNOn
	}, func(d *Deps) {
		relay = startTestRelay(t, nil) // the router installs the real checks
		d.TURN = relay
	})
	a.seedAdmin()
	return a, relay
}

// relayEntry fetches the built-in relay's ICE server entry for a session.
func relayEntry(t *testing.T, c *client) IceServer {
	t.Helper()
	var cfg ICEConfig
	c.get("/api/webrtc/config").decode(t, &cfg)
	if len(cfg.ICEServers) != 1 || cfg.ICEServers[0].Username == "" {
		t.Fatalf("ice servers = %+v, want the built-in relay", cfg.ICEServers)
	}
	return cfg.ICEServers[0]
}

// refusedUnauthorized requires a refused allocation answered with 401, the
// answer for a credential that no longer authenticates.
func refusedUnauthorized(t *testing.T, err error, what string) {
	t.Helper()
	if err == nil {
		t.Fatalf("%s: the TURN credential still allocates", what)
	}
	if !strings.Contains(err.Error(), "401") {
		t.Fatalf("%s: refused with %v, want 401 Unauthorized", what, err)
	}
}

// The built-in relay's credential is bound to the session that fetched it:
// after that session signs out the relay refuses it with 401, while the
// member's other session keeps its own.
func TestBuiltinTURNCredentialDiesWithLogout(t *testing.T) {
	a, relay := newRelayApp(t)
	laptop := a.login("cool_guy", "admin-password-123")
	phone := a.login("cool_guy", "admin-password-123")
	gone, kept := relayEntry(t, laptop), relayEntry(t, phone)
	if res := laptop.post("/api/auth/logout", nil); res.status != http.StatusNoContent {
		t.Fatalf("logout: %d", res.status)
	}
	refusedUnauthorized(t, allocateOn(t, relay, gone.Username, gone.Credential), "after logout")
	if err := allocateOn(t, relay, kept.Username, kept.Credential); err != nil {
		t.Fatalf("the other session's TURN credential was refused: %v", err)
	}
}

// Signing out everywhere retires every credential handed out before it; a new
// sign-in gets one that works.
func TestBuiltinTURNCredentialsDieWithLogoutEverywhere(t *testing.T) {
	a, relay := newRelayApp(t)
	laptop := a.login("cool_guy", "admin-password-123")
	phone := a.login("cool_guy", "admin-password-123")
	first, second := relayEntry(t, laptop), relayEntry(t, phone)
	if res := laptop.post("/api/auth/logout-all", nil); res.status != http.StatusNoContent {
		t.Fatalf("logout-all: %d", res.status)
	}
	refusedUnauthorized(t, allocateOn(t, relay, first.Username, first.Credential), "this session")
	refusedUnauthorized(t, allocateOn(t, relay, second.Username, second.Credential), "the other session")
	fresh := relayEntry(t, a.login("cool_guy", "admin-password-123"))
	if err := allocateOn(t, relay, fresh.Username, fresh.Credential); err != nil {
		t.Fatalf("a new sign-in's TURN credential was refused: %v", err)
	}
}

// Ending another session from the session list ends its relay credential too.
func TestBuiltinTURNCredentialDiesWithASessionEndedFromTheList(t *testing.T) {
	a, relay := newRelayApp(t)
	laptop := a.login("cool_guy", "admin-password-123")
	phone := a.login("cool_guy", "admin-password-123")
	gone, kept := relayEntry(t, laptop), relayEntry(t, phone)
	if res := phone.post("/api/auth/sessions/revoke-others", nil); res.status != http.StatusOK {
		t.Fatalf("revoke-others: %d", res.status)
	}
	refusedUnauthorized(t, allocateOn(t, relay, gone.Username, gone.Credential), "the ended session")
	if err := allocateOn(t, relay, kept.Username, kept.Credential); err != nil {
		t.Fatalf("the session that ended the others was refused: %v", err)
	}
}
