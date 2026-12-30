// Package round implements "Who's in?" rounds: a member asks who joins at a
// time, others say yes, and once enough are in it is announced, once. A round
// hangs on a message (its content is the question) like a poll does, with a
// row in rounds and one in round_answers per member who said yes. It is not a
// community event, and no event code knows it.
//
// Members only: bots cannot ask or answer, and neither can guests, so neither
// is ever counted.
package round

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/chat/mentions"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

var (
	errNotFound = httpx.ErrNotFound("round not found")
	errNoTalk   = httpx.ErrNotFound("Talk not found")
	errOver     = httpx.ErrConflict("this round is over")
	errOwnRound = httpx.ErrConflict("you asked this round and are counted already")
	errNobodyIn = httpx.ErrConflict("nobody has said yes to this round yet")
	errFull     = httpx.ErrConflict("nobody else fits into this round")
	errPlace    = httpx.ErrInvalidInput("a round can be asked in a text channel or in the chat of a Talk")
	errNotAsker = httpx.ErrForbidden("only the member who asked can do that")
	errMembers  = httpx.ErrForbidden("only members can ask or answer a round")
)

// Service creates rounds and takes the answers.
type Service struct {
	DB     *db.Pool
	Perms  *perm.Service
	Events events.Publisher
	// Online resolves @here in the question; nil means nobody is online.
	Online mentions.OnlineSource
	// Push tells members who are not looking; nil while push is off.
	Push Pusher

	creates *httpx.RateLimiter
	answers *httpx.RateLimiter
	// turn is held by whoever loads and sends a round_update, so the last one
	// sent is the newest state.
	turn chan struct{}
	// pushes are the pushes being handed over.
	pushes sync.WaitGroup
}

// NewService returns s with its state. It panics without Perms.
func NewService(s *Service) *Service {
	perm.Must(s.Perms, "round service")
	s.creates = httpx.NewRateLimiter(createsPerMinute, time.Minute).Named("round_create")
	s.answers = httpx.NewRateLimiter(answersPerMinute, time.Minute).Named("round_answer")
	s.turn = make(chan struct{}, 1)
	return s
}

// requireMember refuses bots and guests. A guest holds rights in the chat of
// the Talk their link leads to, so the permission check alone lets them by.
func requireMember(ctx context.Context, q db.Querier, user uuid.UUID) error {
	var bot, guest bool
	err := q.QueryRow(ctx, `SELECT is_bot, is_guest FROM users WHERE id = $1`, user).Scan(&bot, &guest)
	if errors.Is(err, pgx.ErrNoRows) {
		return errMembers
	}
	if err != nil {
		return fmt.Errorf("load asking account: %w", err)
	}
	if bot || guest {
		return errMembers
	}
	return nil
}
