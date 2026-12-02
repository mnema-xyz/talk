//go:build integration

package server

import (
	"net/http"
	"testing"

	"github.com/mnema-xyz/talk/internal/config"
	"github.com/mnema-xyz/talk/internal/turnrelay"
)

// The built-in relay's credential is bound to the session that fetched it:
// after that session signs out the relay refuses it, while the member's other
// session keeps its own.
func TestBuiltinTURNCredentialDiesWithLogout(t *testing.T) {
	var relay *turnrelay.Server
	a := newAppWithDeps(t, false, func(c *config.Config) {
		c.WebRTCBuiltinTURN = config.BuiltinTURNOn
	}, func(d *Deps) {
		relay = startTestRelay(t, nil) // the router installs the real checks
		d.TURN = relay
	})
	a.seedAdmin()
	laptop := a.login("cool_guy", "admin-password-123")
	phone := a.login("cool_guy", "admin-password-123")
	relayEntry := func(c *client) IceServer {
		t.Helper()
		var cfg ICEConfig
		c.get("/api/webrtc/config").decode(t, &cfg)
		if len(cfg.ICEServers) != 1 || cfg.ICEServers[0].Username == "" {
			t.Fatalf("ice servers = %+v, want the built-in relay", cfg.ICEServers)
		}
		return cfg.ICEServers[0]
	}
	gone, kept := relayEntry(laptop), relayEntry(phone)
	if res := laptop.post("/api/auth/logout", nil); res.status != http.StatusNoContent {
		t.Fatalf("logout: %d", res.status)
	}
	if err := allocateOn(t, relay, gone.Username, gone.Credential); err == nil {
		t.Fatal("the signed-out session's TURN credential still allocates")
	}
	if err := allocateOn(t, relay, kept.Username, kept.Credential); err != nil {
		t.Fatalf("the other session's TURN credential was refused: %v", err)
	}
}
