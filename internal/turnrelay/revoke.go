package turnrelay

import (
	"sync"
	"time"

	"github.com/google/uuid"
)

// maxEnded bounds the remembered sign-outs. Past it the expired entries are
// pruned; if that is not enough, arbitrary live entries are dropped as well,
// and the session check after the integrity check refuses those credentials
// instead (with 486 rather than 401; never an allocation).
const maxEnded = 1 << 16

// ended is what the server was told about sign-outs: session ids that were
// signed out and, per member, the lowest token version still valid. It lets
// the auth handler, which runs before the integrity check and may not ask the
// database, refuse a dead session's credential with 401 Unauthorized. Each
// entry is kept for CredentialTTL, after which every credential it could
// refuse has expired anyway. After a restart nothing is remembered: the
// session check, which asks the database, then refuses such a credential.
type ended struct {
	mu       sync.Mutex
	sessions map[string]time.Time       // session id -> forget after
	versions map[uuid.UUID]endedVersion // member -> lowest live token version
}

type endedVersion struct {
	min   int
	until time.Time
}

// EndSession tells the relay that a session was signed out: its credentials
// are refused from now on, and its running allocations close.
func (s *Server) EndSession(id string) {
	if id == "" {
		return
	}
	e := &s.ended
	now := s.now()
	e.mu.Lock()
	if e.sessions == nil || len(e.sessions) >= maxEnded {
		e.sessions = pruneSessions(e.sessions, now)
	}
	e.sessions[id] = now.Add(CredentialTTL)
	e.mu.Unlock()
	s.dropMatching(func(g *guard) bool { return g.session != nil && g.session.ID == id })
}

// RetireTokenVersions tells the relay that a member's token version is now
// current (password change, sign out everywhere): credentials of every older
// version are refused from now on, and their running allocations close.
func (s *Server) RetireTokenVersions(user uuid.UUID, current int) {
	e := &s.ended
	now := s.now()
	e.mu.Lock()
	if e.versions == nil || len(e.versions) >= maxEnded {
		e.versions = pruneVersions(e.versions, now)
	}
	if v, ok := e.versions[user]; !ok || current >= v.min {
		e.versions[user] = endedVersion{min: current, until: now.Add(CredentialTTL)}
	}
	e.mu.Unlock()
	s.dropMatching(func(g *guard) bool {
		return g.user == user && g.session != nil && g.session.TokenVersion < current
	})
}

// sessionEnded reports whether the relay was told that the credential's
// session is over. It never asks the database.
func (s *Server) sessionEnded(c credential) bool {
	if c.session == nil {
		return false
	}
	e := &s.ended
	now := s.now()
	e.mu.Lock()
	defer e.mu.Unlock()
	if until, ok := e.sessions[c.session.ID]; ok && c.session.ID != "" && now.Before(until) {
		return true
	}
	v, ok := e.versions[c.user]
	return ok && now.Before(v.until) && c.session.TokenVersion < v.min
}

// dropMatching closes the allocations the predicate selects.
func (s *Server) dropMatching(match func(*guard) bool) {
	s.mu.Lock()
	var drop []*guard
	for g := range s.guards {
		if match(g) {
			drop = append(drop, g)
		}
	}
	s.mu.Unlock()
	for _, g := range drop {
		_ = g.Close()
	}
}

func pruneSessions(m map[string]time.Time, now time.Time) map[string]time.Time {
	out := make(map[string]time.Time, len(m)/2+1)
	for id, until := range m {
		if now.Before(until) && len(out) < maxEnded/2 {
			out[id] = until
		}
	}
	return out
}

func pruneVersions(m map[uuid.UUID]endedVersion, now time.Time) map[uuid.UUID]endedVersion {
	out := make(map[uuid.UUID]endedVersion, len(m)/2+1)
	for id, v := range m {
		if now.Before(v.until) && len(out) < maxEnded/2 {
			out[id] = v
		}
	}
	return out
}
