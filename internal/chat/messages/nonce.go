package messages

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// The client nonce makes a send idempotent (migration 0100): a member's second
// send of the same nonce returns the first message, or, when that message was
// deleted meanwhile, says so instead of posting the text again.

const (
	nonceKey = "message_nonces_pkey"
	// nonceLifetime is how long a retry can still find its nonce.
	nonceLifetime = 24 * time.Hour
)

var errNonceMessageDeleted = httpx.NewAPIError(http.StatusGone, httpx.CodeMessageDeleted, "this message was deleted and is not sent again")

// IsNonceConflict reports whether err is the primary key refusing a second
// send with the same author and nonce.
func IsNonceConflict(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.ConstraintName == nonceKey
}

// recordNonce remembers the nonce of a new message in the transaction that
// stores it.
func recordNonce(ctx context.Context, tx pgx.Tx, nm NewMessage, id uuid.UUID) error {
	if nm.Nonce == nil {
		return nil
	}
	_, err := tx.Exec(ctx, `INSERT INTO message_nonces (user_id, nonce, channel_id, message_id) VALUES ($1, $2, $3, $4)`,
		nm.UserID, *nm.Nonce, nm.ChannelID, id)
	return err
}

// Replay is what Post does with a nonce before anything else, for an entry
// point that inserts on its own (a voice message): the earlier message, 410
// when it is gone, or nil when the nonce is new. A retry is answered before
// the Send check: it only ever returns the author's own message in this
// channel, and a member who was timed out since the first attempt must not see
// a stored message turn into 403. Seeing the channel is still required:
// someone who lost access gets the normal refusal, not the message.
func (s *Service) Replay(ctx context.Context, actor Actor, channel, nonce uuid.UUID) (*Posted, error) {
	if _, err := s.decide(ctx, actor, channel, perm.ViewChannel); err != nil {
		return nil, err
	}
	return s.replay(ctx, actor.ID, PostCommand{ChannelID: channel, Nonce: &nonce})
}

// PruneNonces forgets nonces older than a day: no client retries that late.
func PruneNonces(ctx context.Context, q db.Querier) (int64, error) {
	tag, err := q.Exec(ctx, `DELETE FROM message_nonces WHERE created_at < now() - make_interval(secs => $1)`, nonceLifetime.Seconds())
	return tag.RowsAffected(), err
}
