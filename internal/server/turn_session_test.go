package server

import (
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v3/internal/auth"
	"github.com/mnema-xyz/talk/v3/internal/turnrelay"
)

// liveCalls records what the account handlers asked of the hub.
type liveCalls struct {
	auth.LiveControl
	users    []uuid.UUID
	sessions []string
}

func (l *liveCalls) DisconnectUser(id uuid.UUID)  { l.users = append(l.users, id) }
func (l *liveCalls) DisconnectSession(jti string) { l.sessions = append(l.sessions, jti) }

func wantUnauthorized(t *testing.T, err error, what string) {
	t.Helper()
	if err == nil || !strings.Contains(err.Error(), "401") {
		t.Fatalf("%s: allocation answered %v, want 401 Unauthorized", what, err)
	}
}

func TestAccountHandlersUseTheHubAsIsWithoutTheBuiltinRelay(t *testing.T) {
	hub := &liveCalls{}
	if got := (&components{}).liveControl(hub); got != auth.LiveControl(hub) {
		t.Fatalf("live control = %T, want the hub itself", got)
	}
}

func TestSignOutsReachTheBuiltinRelayAndTheHub(t *testing.T) {
	relay := startTestRelay(t, func(uuid.UUID) bool { return true })
	hub := &liveCalls{}
	versions := map[uuid.UUID]int{}
	live := (&components{d: Deps{TURN: relay}}).liveControl(hub).(relayLive)
	live.tokenVersion = func(id uuid.UUID) (int, bool) { tv, ok := versions[id]; return tv, ok }

	changed, signedOut := uuid.New(), uuid.New()
	u, p, _ := relay.SessionCredentials(changed, turnrelay.Session{ID: uuid.NewString(), TokenVersion: 1})
	live.DisconnectUser(changed) // the version could not be read: nothing is retired
	if err := allocateOn(t, relay, u, p); err != nil {
		t.Fatalf("a credential was refused although its version was not read: %v", err)
	}
	versions[changed] = 2
	live.DisconnectUser(changed)
	wantUnauthorized(t, allocateOn(t, relay, u, p), "older token version")

	sess := turnrelay.Session{ID: uuid.NewString(), TokenVersion: 1}
	su, sp, _ := relay.SessionCredentials(signedOut, sess)
	live.DisconnectSession(sess.ID)
	wantUnauthorized(t, allocateOn(t, relay, su, sp), "signed-out session")

	if len(hub.users) != 2 || len(hub.sessions) != 1 || hub.sessions[0] != sess.ID {
		t.Fatalf("hub saw users %v and sessions %v, want every call passed on", hub.users, hub.sessions)
	}
}
