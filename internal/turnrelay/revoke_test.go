package turnrelay

import (
	"strings"
	"testing"

	"github.com/google/uuid"
)

// alwaysAlive is a session check that never knows of a sign-out, so only what
// the server reported to the relay can refuse a credential.
func alwaysAlive(uuid.UUID, Session) (bool, error) { return true, nil }

func refusedUnauthorized(t *testing.T, err error) {
	t.Helper()
	if err == nil {
		t.Fatal("the credential still allocates")
	}
	if !strings.Contains(err.Error(), "401") {
		t.Fatalf("refused with %v, want 401 Unauthorized", err)
	}
}

func TestASignedOutSessionIsRefusedWithUnauthorized(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	h.srv.SetSessionCheck(alwaysAlive)
	member := uuid.New()
	gone, kept := Session{ID: uuid.NewString(), TokenVersion: 3}, Session{ID: uuid.NewString(), TokenVersion: 3}
	ug, pg, _ := h.srv.SessionCredentials(member, gone)
	uk, pk, _ := h.srv.SessionCredentials(member, kept)
	if _, err := h.dial(ug, pg).Allocate(); err != nil {
		t.Fatalf("allocation before the sign-out: %v", err)
	}

	h.srv.EndSession(gone.ID)
	if n := awaitAllocations(h, 0); n != 0 {
		t.Fatalf("allocations = %d after the sign-out, want 0", n)
	}
	_, err := h.dial(ug, pg).Allocate()
	refusedUnauthorized(t, err)
	if _, err := h.dial(uk, pk).Allocate(); err != nil {
		t.Fatalf("the member's other session was refused: %v", err)
	}

	h.advance(CredentialTTL)
	if h.srv.sessionEnded(credential{user: member, session: &gone}) {
		t.Fatal("a sign-out is remembered past the credential lifetime")
	}
}

func TestANewTokenVersionRefusesOlderCredentialsWithUnauthorized(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	h.srv.SetSessionCheck(alwaysAlive)
	member, other := uuid.New(), uuid.New()
	old := Session{ID: uuid.NewString(), TokenVersion: 1}
	uo, po, _ := h.srv.SessionCredentials(member, old)
	if _, err := h.dial(uo, po).Allocate(); err != nil {
		t.Fatalf("allocation before the version moved on: %v", err)
	}

	h.srv.RetireTokenVersions(member, 2)
	h.srv.RetireTokenVersions(member, 1) // a late, older report changes nothing
	if n := awaitAllocations(h, 0); n != 0 {
		t.Fatalf("allocations = %d after the version moved on, want 0", n)
	}
	_, err := h.dial(uo, po).Allocate()
	refusedUnauthorized(t, err)
	for _, c := range []struct {
		user uuid.UUID
		tv   int
	}{{member, 2}, {other, 1}} {
		u, p, _ := h.srv.SessionCredentials(c.user, Session{ID: uuid.NewString(), TokenVersion: c.tv})
		if _, err := h.dial(u, p).Allocate(); err != nil {
			t.Fatalf("a current credential (version %d) was refused: %v", c.tv, err)
		}
	}
}

func TestEndedSessionsStayBounded(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	for i := 0; i < maxEnded+1; i++ {
		h.srv.EndSession(uuid.NewString())
	}
	h.srv.EndSession("") // a legacy token without an id ends nothing
	if n := len(h.srv.ended.sessions); n > maxEnded {
		t.Fatalf("%d remembered sign-outs, want at most %d", n, maxEnded)
	}
	h.advance(CredentialTTL)
	for i := 0; i < maxEnded+1; i++ {
		h.srv.RetireTokenVersions(uuid.New(), 1)
	}
	if n := len(h.srv.ended.versions); n > maxEnded {
		t.Fatalf("%d remembered token versions, want at most %d", n, maxEnded)
	}
}
