package turnrelay

import (
	"strings"
	"testing"

	"github.com/google/uuid"
)

// restart replaces the relay with a new one on the same port, as an update of
// the server does. The session check has to be installed again.
func (h *harness) restart() {
	h.t.Helper()
	opts := h.srv.opts
	_ = h.srv.Close()
	srv, err := Start(opts)
	if err != nil {
		h.t.Fatal(err)
	}
	h.srv = srv
	h.t.Cleanup(func() { _ = srv.Close() })
}

// A tab that was open during an update rejoins its call with the credentials
// it already has.
func TestCredentialsStillWorkAfterARestart(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	table := &sessionTable{revoked: map[string]bool{}}
	h.srv.SetSessionCheck(table.check)
	name, password, _ := h.srv.SessionCredentials(uuid.New(), Session{ID: uuid.NewString(), TokenVersion: 1})

	h.restart()
	h.srv.SetSessionCheck(table.check)
	if _, err := h.dial(name, password).Allocate(); err != nil {
		t.Fatalf("the credentials from before the restart were refused: %v", err)
	}
	if _, err := h.dial(name, password+"x").Allocate(); err == nil || !strings.Contains(err.Error(), "401") {
		t.Fatalf("a wrong password: %v, want 401", err)
	}
}

// The relay forgets at a restart which sessions signed out. Their credentials
// are correctly signed, so the session check has to refuse them.
func TestSignedOutSessionStaysRefusedAfterARestart(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	table := &sessionTable{revoked: map[string]bool{}}
	h.srv.SetSessionCheck(table.check)
	sess := Session{ID: uuid.NewString(), TokenVersion: 1}
	name, password, _ := h.srv.SessionCredentials(uuid.New(), sess)
	table.signOut(sess.ID)
	h.srv.EndSession(sess.ID)

	h.restart()
	h.srv.SetSessionCheck(table.check)
	if _, err := h.dial(name, password).Allocate(); err == nil {
		t.Fatal("a signed-out session's credentials allocate after a restart")
	}
	if n := h.srv.Status().Allocations; n != 0 {
		t.Fatalf("allocations = %d, want 0", n)
	}
}
