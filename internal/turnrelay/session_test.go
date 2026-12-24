package turnrelay

import (
	"net"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

// sessionTable is a session check that knows which session ids are signed out.
type sessionTable struct {
	mu      sync.Mutex
	revoked map[string]bool
}

func (s *sessionTable) check(_ uuid.UUID, sess Session) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return !s.revoked[sess.ID], nil
}

func (s *sessionTable) signOut(id string) {
	s.mu.Lock()
	s.revoked[id] = true
	s.mu.Unlock()
}

func awaitAllocations(h *harness, want int) int {
	deadline := time.Now().Add(3 * time.Second)
	for h.srv.Status().Allocations != want && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	return h.srv.Status().Allocations
}

func TestSignedOutSessionCredentialsStopWorking(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	table := &sessionTable{revoked: map[string]bool{}}
	h.srv.SetSessionCheck(table.check)
	id := uuid.New()
	kept, gone := Session{ID: uuid.NewString(), TokenVersion: 2}, Session{ID: uuid.NewString(), TokenVersion: 2}
	uk, pk, _ := h.srv.SessionCredentials(id, kept)
	ug, pg, _ := h.srv.SessionCredentials(id, gone)
	for _, c := range [][2]string{{uk, pk}, {ug, pg}} {
		if _, err := h.dial(c[0], c[1]).Allocate(); err != nil {
			t.Fatalf("allocation with a live session: %v", err)
		}
	}

	table.signOut(gone.ID)
	h.advance(2 * verdictTTL)
	// The next verified request of the signed-out session ends its allocation;
	// the member's other session keeps its call.
	h.srv.events().OnAuth(&net.UDPAddr{IP: net.IPv4(192, 0, 2, 1), Port: 4000}, nil, "UDP", ug, Realm, "Refresh", true)
	if n := awaitAllocations(h, 1); n != 1 {
		t.Fatalf("allocations = %d after one of two sessions signed out, want 1", n)
	}
	if _, err := h.dial(ug, pg).Allocate(); err == nil {
		t.Fatal("a signed-out session's credentials still allocate")
	}
	if _, err := h.dial(uk, pk).Allocate(); err != nil {
		t.Fatalf("the live session was refused: %v", err)
	}
}

func TestSessionCredentialsRefusedUntilTheCheckIsInstalled(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	u, p, _ := h.srv.SessionCredentials(uuid.New(), Session{ID: uuid.NewString()})
	if _, err := h.dial(u, p).Allocate(); err == nil {
		t.Fatal("a session-bound credential allocated without a session check")
	}
}

func TestSessionCredentialsNeverOutliveTheSession(t *testing.T) {
	a, err := newAuthority(testSecret)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1_800_000_000, 0)
	id := uuid.New()
	sess := Session{ID: uuid.NewString(), TokenVersion: 4, Expires: now.Add(20 * time.Minute)}
	user, pass, exp := a.mintForSession(id, sess, now, CredentialTTL)
	if !exp.Equal(sess.Expires) {
		t.Fatalf("expires %v, want the session's expiry %v", exp, sess.Expires)
	}
	if pass != a.password(user) {
		t.Fatal("password is not derived from the username")
	}
	got, err := a.check(user, now)
	if err != nil || got.user != id || got.session == nil || got.session.ID != sess.ID || got.session.TokenVersion != 4 {
		t.Fatalf("check = %+v %v", got, err)
	}
	_, _, exp = a.mintForSession(id, Session{}, now, time.Hour)
	if !exp.Equal(now.Add(time.Hour)) {
		t.Fatalf("a session without an expiry gave %v, want the TTL", exp)
	}
}
