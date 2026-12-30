package core

import (
	"context"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/db"
)

// Round is the "Who's in?" on a message (internal/round); the message's
// content is the question and its author asked. It is the same for every
// viewer, so it travels in message_create and in message lists.
type Round struct {
	StartTime time.Time `json:"start_time" format:"date-time"`
	// ClosesAt is when it takes no more answers as things stand: the start,
	// or two hours after it once enough were in or when it was asked for now.
	ClosesAt time.Time `json:"closes_at" format:"date-time"`
	// Needed is how many besides the asker make it enough. Going ahead with
	// fewer lowers it to those who are in.
	Needed int `json:"needed" minimum:"1" maximum:"50"`
	// In are the members who said yes, the first one first, without the asker.
	In []uuid.UUID `json:"in" format:"uuid"`
	// TalkID is where it happens. A viewer may not see that Talk: a client
	// names it only when it is in its own list.
	TalkID *uuid.UUID `json:"talk_id,omitempty" binding:"optional" format:"uuid"`
	// State is open (it takes answers), called_off, too_few (it closed and
	// never had enough) or over. A client shows one it does not know like over:
	// named here and not as an enum, so a new one breaks no older client.
	State string `json:"state" example:"open"`
}

// Conditions on a row of rounds, by the clock of the database.
const (
	// RoundPlannedSQL: it was not asked for now, that is for a start within
	// the next 15 minutes.
	RoundPlannedSQL = `rounds.start_time > rounds.created_at + INTERVAL '15 minutes'`
	// RoundClosesSQL is Round.ClosesAt.
	RoundClosesSQL = `CASE WHEN rounds.ready_at IS NULL AND ` + RoundPlannedSQL + ` THEN rounds.start_time ELSE rounds.start_time + INTERVAL '2 hours' END`
	// RoundOpenSQL: it takes answers and counts against the limits on open
	// ones. It goes by the clock and does not wait for the tick to end it.
	RoundOpenSQL = `(rounds.off_at IS NULL AND rounds.ended_at IS NULL AND rounds.message_id IS NOT NULL AND clock_timestamp() < ` + RoundClosesSQL + `)`
)

// rounds is the messages.rounds flag. It stays off until the web app can show
// a round. While it is off, no route of a round exists and no answer carries one.
var rounds atomic.Bool

// RoundsOn reports whether "Who's in?" is served.
func RoundsOn() bool { return rounds.Load() }

// SetRoundsForTests turns it on or off and returns the function that restores
// the previous value. A test that calls it must not run in parallel with one
// that reads the flag.
func SetRoundsForTests(on bool) func() {
	if !testing.Testing() {
		panic("core: SetRoundsForTests outside a test")
	}
	was := rounds.Swap(on)
	return func() { rounds.Store(was) }
}

const roundsSQL = `
		SELECT message_id, start_time, ` + RoundClosesSQL + `, needed, talk_id,
		       CASE WHEN off_at IS NOT NULL THEN 'called_off' WHEN ` + RoundOpenSQL + ` THEN 'open'
		            WHEN ready_at IS NULL THEN 'too_few' ELSE 'over' END,
		       ARRAY(SELECT a.user_id FROM round_answers a WHERE a.round_id = rounds.id ORDER BY a.created_at, a.user_id)
		FROM rounds WHERE message_id = ANY($1)`

// LoadRound returns the round of a message, or nil when it has none.
func LoadRound(ctx context.Context, q db.Querier, messageID uuid.UUID) (*Round, error) {
	rows, err := q.Query(ctx, roundsSQL, []uuid.UUID{messageID})
	if err != nil {
		return nil, fmt.Errorf("load round: %w", err)
	}
	defer rows.Close()
	var out *Round
	if err := scanRounds(rows, func(_ uuid.UUID, r *Round) { out = r }); err != nil {
		return nil, fmt.Errorf("load round: %w", err)
	}
	return out, nil
}

// QueueRounds queues the query that fills msgs[].Round, while rounds are served.
func QueueRounds(_ context.Context, b *pgx.Batch, msgs []Message, idx map[uuid.UUID]int, ids []uuid.UUID) {
	if !RoundsOn() {
		return
	}
	b.Queue(roundsSQL, ids).Query(func(rows pgx.Rows) error {
		if err := scanRounds(rows, func(id uuid.UUID, r *Round) { msgs[idx[id]].Round = r }); err != nil {
			return fmt.Errorf("load rounds: %w", err)
		}
		return nil
	})
}

func scanRounds(rows pgx.Rows, found func(uuid.UUID, *Round)) error {
	for rows.Next() {
		var id uuid.UUID
		var r Round
		if err := rows.Scan(&id, &r.StartTime, &r.ClosesAt, &r.Needed, &r.TalkID, &r.State, &r.In); err != nil {
			return err
		}
		found(id, &r)
	}
	return rows.Err()
}
