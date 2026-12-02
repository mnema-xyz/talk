package turnrelay

import (
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
)

// Session is the sign-in session a credential is bound to: its id (the
// token's jti, empty for tokens issued before session ids existed), the
// account's token version when it was issued and when it expires. A bound
// credential stops working as soon as the session is signed out, the token
// version moves on (password change, sign out everywhere) or the session
// expires, instead of living on for CredentialTTL.
type Session struct {
	ID           string
	TokenVersion int
	Expires      time.Time
}

// SessionCheck reports whether a member's sign-in session is still alive. A
// non-nil error means "could not tell"; it is treated like RelayCheck's.
type SessionCheck func(user uuid.UUID, sess Session) (bool, error)

// SetSessionCheck installs the check for credentials bound to a session.
// Until it is set, every bound credential is refused.
func (s *Server) SetSessionCheck(fn SessionCheck) {
	if fn == nil {
		fn = func(uuid.UUID, Session) (bool, error) { return false, nil }
	}
	s.sessions.check.Store(&fn)
}

// SessionCredentials mints credentials for one member bound to their sign-in
// session: valid for CredentialTTL at most, never past the session's expiry,
// and refused once the session is signed out.
func (s *Server) SessionCredentials(user uuid.UUID, sess Session) (username, password string, expires time.Time) {
	return s.auth.mintForSession(user, sess, s.now(), CredentialTTL)
}

// sessionVerdicts caches the answers of the session check for verdictTTL, so
// the refreshes and permissions of a running call do not each ask the
// database.
type sessionVerdicts struct {
	check atomic.Pointer[SessionCheck]
	mu    sync.Mutex
	m     map[sessionKey]verdict
}

type sessionKey struct {
	user uuid.UUID
	id   string
	tv   int
}

// sessionAlive reports whether the credential's session may still be used.
// A credential without a session is not bound to one.
func (s *Server) sessionAlive(c credential) (bool, error) {
	if c.session == nil {
		return true, nil
	}
	key := sessionKey{user: c.user, id: c.session.ID, tv: c.session.TokenVersion}
	now := s.now()
	v := &s.sessions
	v.mu.Lock()
	if got, ok := v.m[key]; ok && now.Sub(got.at) < verdictTTL {
		v.mu.Unlock()
		return got.ok, nil
	}
	v.mu.Unlock()
	ok, err := (*v.check.Load())(c.user, *c.session)
	if err != nil {
		return false, err
	}
	v.mu.Lock()
	if v.m == nil || len(v.m) > 4096 {
		v.m = map[sessionKey]verdict{}
	}
	v.m[key] = verdict{ok: ok, at: now}
	v.mu.Unlock()
	return ok, nil
}

// dropSession closes every allocation made with credentials of this session.
func (s *Server) dropSession(c credential) {
	if c.session == nil {
		return
	}
	s.mu.Lock()
	var drop []*guard
	for g := range s.guards {
		if g.user == c.user && g.session != nil && *g.session == *c.session {
			drop = append(drop, g)
		}
	}
	s.mu.Unlock()
	for _, g := range drop {
		_ = g.Close()
	}
}

// mayUse is the full answer for a credential whose request passed the
// integrity check: the member may join voice and the session is alive. A
// definite no for the session ends its allocations.
func (s *Server) mayUse(c credential) (bool, error) {
	if ok, err := s.mayJoin(c.user); err != nil || !ok {
		return ok, err
	}
	ok, err := s.sessionAlive(c)
	if err == nil && !ok {
		s.dropSession(c)
	}
	return ok, err
}
