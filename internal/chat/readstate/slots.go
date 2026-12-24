package readstate

import (
	"context"
	"net/http"
	"sync"

	"github.com/google/uuid"

	"github.com/mnema-xyz/talk/v3/internal/httpx"
)

const (
	// maxCountsPerUser is how many unread summaries of one member the database
	// counts at once: a summary walks everything the member has not read.
	maxCountsPerUser = 2
	// maxWaitingPerUser is how many more of a member's requests wait their turn
	// (several devices that reconnect together); further ones are refused.
	maxWaitingPerUser = 20
)

// counting are the unread summaries in flight in this process.
var counting countSlots

// countSlots are the places for unread summaries, per member.
type countSlots struct {
	mu    sync.Mutex
	users map[uuid.UUID]*userSlots
}

type userSlots struct {
	running chan struct{}
	// present counts the requests that hold a place or wait for one.
	present int
}

// acquire waits for one of the member's places and returns the func that gives
// it back. It fails when ctx ends first or too many requests wait already.
func (s *countSlots) acquire(ctx context.Context, user uuid.UUID) (func(), error) {
	u := s.enter(user)
	if u == nil {
		return nil, httpx.NewAPIError(http.StatusTooManyRequests, httpx.CodeRateLimited, "too many unread summaries at the same time; try again in a moment")
	}
	select {
	case u.running <- struct{}{}:
		return func() {
			<-u.running
			s.leave(user)
		}, nil
	case <-ctx.Done():
		s.leave(user)
		return nil, ctx.Err()
	}
}

func (s *countSlots) enter(user uuid.UUID) *userSlots {
	s.mu.Lock()
	defer s.mu.Unlock()
	u := s.users[user]
	if u == nil {
		if s.users == nil {
			s.users = map[uuid.UUID]*userSlots{}
		}
		u = &userSlots{running: make(chan struct{}, maxCountsPerUser)}
		s.users[user] = u
	}
	if u.present >= maxCountsPerUser+maxWaitingPerUser {
		return nil
	}
	u.present++
	return u
}

func (s *countSlots) leave(user uuid.UUID) {
	s.mu.Lock()
	defer s.mu.Unlock()
	u := s.users[user]
	if u.present--; u.present == 0 {
		delete(s.users, user)
	}
}
