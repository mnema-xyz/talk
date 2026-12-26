package talknotice

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/mnema-xyz/talk/v4/internal/db"
)

// resolveTalk maps a voice room to the Talk whose bells and talk_occupied row
// it counts toward: a temporary Talk counts as its lobby, a conversation's
// Talk and non-Talk channels do not count at all.
func resolveTalk(ctx context.Context, q db.Querier, channel uuid.UUID) (uuid.UUID, bool, error) {
	var target uuid.UUID
	err := q.QueryRow(ctx, `SELECT CASE WHEN is_temp THEN lobby_id ELSE id END
		FROM channels
		WHERE id = $1 AND type = 'voice' AND dm_id IS NULL AND (NOT is_temp OR lobby_id IS NOT NULL)`, channel).Scan(&target)
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, false, nil
	}
	if err != nil {
		return uuid.Nil, false, fmt.Errorf("resolve talk: %w", err)
	}
	return target, true, nil
}

// countableMembers returns the subset of users who may be named and counted
// for Talk notices. Guests, bots and erased accounts are dropped before
// may_be_named and before namedByDefault.
func countableMembers(ctx context.Context, q db.Querier, users []uuid.UUID) (map[uuid.UUID]bool, error) {
	if len(users) == 0 {
		return nil, nil
	}
	rows, err := q.Query(ctx, `SELECT u.id
		FROM users u
		LEFT JOIN talk_notice_prefs p ON p.user_id = u.id
		WHERE u.id = ANY($1)
		  AND NOT u.is_guest
		  AND NOT u.is_bot
		  AND u.deleted_at IS NULL
		  AND COALESCE(p.may_be_named, $2)`, users, namedByDefault)
	if err != nil {
		return nil, fmt.Errorf("load countable members: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, fmt.Errorf("load countable members: %w", err)
	}
	out := make(map[uuid.UUID]bool, len(ids))
	for _, id := range ids {
		out[id] = true
	}
	return out, nil
}

// wasEmptyFor reports whether channel has had no talk_occupied heartbeat
// within emptyFor, measured on the database's clock when now is nil. A Talk
// with no row yet counts as empty.
func wasEmptyFor(ctx context.Context, q db.Querier, channel uuid.UUID, now *time.Time, emptyFor time.Duration) (bool, error) {
	var empty bool
	err := q.QueryRow(ctx, `SELECT seen_at <= COALESCE($2::timestamptz, NOW()) - make_interval(secs => $3)
		FROM talk_occupied WHERE channel_id = $1`, channel, now, emptyFor.Seconds()).Scan(&empty)
	if errors.Is(err, pgx.ErrNoRows) {
		return true, nil
	}
	if err != nil {
		return false, fmt.Errorf("check talk occupied: %w", err)
	}
	return empty, nil
}

// writeOccupied records that channel is occupied now (on the database's clock
// when now is nil). It returns exists=false when the channel was deleted.
func writeOccupied(ctx context.Context, q db.Querier, channel uuid.UUID, now *time.Time) (bool, error) {
	_, err := q.Exec(ctx, `INSERT INTO talk_occupied (channel_id, seen_at)
		VALUES ($1, COALESCE($2::timestamptz, NOW()))
		ON CONFLICT (channel_id) DO UPDATE
		SET seen_at = GREATEST(talk_occupied.seen_at, EXCLUDED.seen_at)`, channel, now)
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.ConstraintName == "talk_occupied_channel_id_fkey" {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("write talk occupied: %w", err)
	}
	return true, nil
}
