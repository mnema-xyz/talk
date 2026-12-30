package round

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/push"
)

// row is a round whose database row this transaction holds.
type row struct {
	id     uuid.UUID
	asker  uuid.UUID
	needed int
	// in is how many said yes, once count ran.
	in int
	// announced: there were enough before (ready_at).
	announced bool
	// channel, message and talk are nil once they were deleted.
	channel, message, talk *uuid.UUID
	start                  time.Time
}

const rowSQL = `id, created_by, needed, ready_at IS NOT NULL, channel_id, message_id, talk_id, start_time`

func (r *row) targets() []any {
	return []any{&r.id, &r.asker, &r.needed, &r.announced, &r.channel, &r.message, &r.talk, &r.start}
}

// lockAsker takes the row of who asked the round (FOR KEY SHARE) before the
// round's own is locked. The notices to them need it, and an erasure of the
// asker holds it while it deletes their rounds: the other way round, the two
// would wait for each other. Who asked never changes, so it is read unlocked.
func lockAsker(ctx context.Context, tx pgx.Tx, which string, args ...any) error {
	if _, err := tx.Exec(ctx, `SELECT 1 FROM users WHERE id = (SELECT created_by FROM rounds WHERE `+which+`) FOR KEY SHARE`, args...); err != nil {
		return fmt.Errorf("lock who asked a round: %w", err)
	}
	return nil
}

// lock reads the round of a message and whether it is open. It holds the row
// until the commit, so the answers of one round are counted one after the
// other and only one of them finds it newly enough.
func lock(ctx context.Context, tx pgx.Tx, channel, message uuid.UUID) (r row, open bool, err error) {
	if err := lockAsker(ctx, tx, `message_id = $1 AND channel_id = $2`, message, channel); err != nil {
		return r, false, err
	}
	err = tx.QueryRow(ctx, `SELECT `+rowSQL+`, `+core.RoundOpenSQL+` FROM rounds WHERE message_id = $1 AND channel_id = $2 FOR NO KEY UPDATE`,
		message, channel).Scan(append(r.targets(), &open)...)
	if errors.Is(err, pgx.ErrNoRows) {
		return r, false, errNotFound
	}
	if err != nil {
		return r, false, fmt.Errorf("load round: %w", err)
	}
	return r, open, nil
}

func (r *row) count(ctx context.Context, tx pgx.Tx) error {
	if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM round_answers WHERE round_id = $1`, r.id).Scan(&r.in); err != nil {
		return fmt.Errorf("count round answers: %w", err)
	}
	return nil
}

// claimReady notes that there are enough, which happens once. Within the last
// 15 minutes before the start the reminder would say the same again, so it
// counts as done. to is who hears of it.
func (r row) claimReady(ctx context.Context, tx pgx.Tx, snap *perm.Snapshot, to crowd) (news, error) {
	if _, err := tx.Exec(ctx, `UPDATE rounds SET ready_at = clock_timestamp(),
		reminded_at = CASE WHEN clock_timestamp() >= start_time - INTERVAL '15 minutes' THEN COALESCE(reminded_at, clock_timestamp()) ELSE reminded_at END
		WHERE id = $1`, r.id); err != nil {
		return news{}, fmt.Errorf("claim round announcement: %w", err)
	}
	return r.compose(ctx, tx, snap, push.RoundReady, to)
}
