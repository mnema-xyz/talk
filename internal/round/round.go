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

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/chat/mentions"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// openSQL is the condition "the round in rounds is still on": not called off,
// not ended, its message there, and its start less than two hours ago. An open
// round takes answers and counts against the limits on open rounds.
const openSQL = `rounds.off_at IS NULL AND rounds.ended_at IS NULL AND rounds.message_id IS NOT NULL
	AND rounds.start_time > clock_timestamp() - INTERVAL '2 hours'`

var (
	errNotFound = httpx.ErrNotFound("round not found")
	errNoTalk   = httpx.ErrNotFound("Talk not found")
	errOver     = httpx.ErrConflict("this round is over")
	errOwnRound = httpx.ErrConflict("you asked this round and are counted already")
	errFull     = httpx.ErrConflict("nobody else fits into this round")
	errPlace    = httpx.ErrInvalidInput("a round can be asked in a text channel or in the chat of a Talk")
	errMembers  = httpx.ErrForbidden("only members can ask or answer a round")
)

// Service creates rounds and takes the answers.
type Service struct {
	DB    *db.Pool
	Perms *perm.Service
	// Online resolves @here in the question; nil means nobody is online.
	Online mentions.OnlineSource
}

// NewService returns s. It panics without Perms.
func NewService(s Service) *Service {
	perm.Must(s.Perms, "round service")
	return &s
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
