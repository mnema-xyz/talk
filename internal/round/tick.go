package round

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/push"
	"github.com/mnema-xyz/talk/v4/internal/worker"
)

// tickEvery is how often the rounds are looked at.
const tickEvery = 10 * time.Second

// What is due on a round that has not ended, by the clock of the database.
const (
	// goneSQL: called off by the asker, or its message was deleted, by whoever
	// or whatever.
	goneSQL = `(rounds.off_at IS NOT NULL OR rounds.message_id IS NULL)`
	// closedSQL: it takes no more answers.
	closedSQL = `(clock_timestamp() >= ` + core.RoundClosesSQL + `)`
	// remindSQL: 15 minutes before the start, or as soon after as the server
	// can; two hours after the start the round has closed, which comes first.
	// A round asked for now is not reminded of.
	remindSQL = `(rounds.reminded_at IS NULL AND ` + core.RoundPlannedSQL + ` AND clock_timestamp() >= rounds.start_time - INTERVAL '15 minutes')`
	dueSQL    = `rounds.ended_at IS NULL AND (` + goneSQL + ` OR ` + closedSQL + ` OR ` + remindSQL + `)`
)

// Run looks at the rounds every tickEvery until ctx ends.
func (s *Service) Run(ctx context.Context) {
	t := time.NewTicker(tickEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			worker.Tick(worker.JobRounds, func() error {
				err := s.Tick(ctx)
				if err != nil && ctx.Err() == nil {
					slog.Error("rounds tick failed", "err", err)
				}
				return worker.IgnoreDone(ctx, err)
			})
		}
	}
}

// Tick does what is due: it ends rounds, reminds of them, and removes those
// without a message a week after their end: their notices go with them, and
// somebody away for the weekend is to read theirs. A round that fails does not hold up
// the others; it stays due.
func (s *Service) Tick(ctx context.Context) error {
	rows, err := s.DB.Query(ctx, `SELECT id FROM rounds WHERE `+dueSQL+` ORDER BY start_time`)
	if err != nil {
		return fmt.Errorf("list due rounds: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return fmt.Errorf("list due rounds: %w", err)
	}
	var failed error
	for _, id := range ids {
		ended, err := s.settle(ctx, id)
		failed = errors.Join(failed, err)
		if ended == nil || ended.channel == nil || ended.message == nil {
			continue
		}
		if _, err := s.publish(ctx, *ended.channel, *ended.message); err != nil && !errors.Is(err, errNotFound) {
			failed = errors.Join(failed, err)
		}
	}
	if _, err := s.DB.Exec(ctx, `DELETE FROM rounds WHERE message_id IS NULL AND ended_at < clock_timestamp() - INTERVAL '7 days'`); err != nil {
		failed = errors.Join(failed, fmt.Errorf("remove rounds without a message: %w", err))
	}
	return failed
}

// settle claims the one thing that is due on the round, if any, and tells
// those concerned. The permissions are read before the claim, so that without
// them it stays due. It returns the round when that ended it: its card is
// another one then.
func (s *Service) settle(ctx context.Context, id uuid.UUID) (*row, error) {
	snap, err := s.Perms.Snapshot(ctx)
	if err != nil {
		return nil, fmt.Errorf("load permissions for a round: %w", err)
	}
	var r row
	var n news
	var step due
	err = pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		if r, step, err = lockDue(ctx, tx, id); err != nil || step.claim == "" {
			return err
		}
		if _, err := tx.Exec(ctx, step.claim, id); err != nil {
			return fmt.Errorf("claim a round: %w", err)
		}
		if step.kind != "" {
			n, err = r.compose(ctx, tx, snap, step.kind, step.to)
			n.round.In, n.round.Missing, n.late = r.in, r.needed-r.in, step.late
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	s.tell(ctx, n)
	if step.ends {
		return &r, nil
	}
	return nil, nil
}

// due is what a tick does to a round: the claim, and what is told (kind empty:
// nothing), to whom. ends says that the card changes with it, late that it is
// too late for a push.
type due struct {
	claim string
	kind  push.RoundKind
	to    crowd
	ends  bool
	late  bool
}

const (
	claimOff      = `UPDATE rounds SET ended_at = clock_timestamp(), off_at = COALESCE(off_at, clock_timestamp()) WHERE id = $1`
	claimEnd      = `UPDATE rounds SET ended_at = clock_timestamp() WHERE id = $1`
	claimReminder = `UPDATE rounds SET reminded_at = clock_timestamp() WHERE id = $1`
)

// lockDue locks the round if something is due on it and says what. Whoever
// waited for the row sees it as it is then: a claim made meanwhile leaves
// nothing due.
func lockDue(ctx context.Context, tx pgx.Tx, id uuid.UUID) (row, due, error) {
	var r row
	if err := lockAsker(ctx, tx, `id = $1`, id); err != nil {
		return r, due{}, err
	}
	var gone, closed, inTime, late bool
	// inTime: called off before the start, or before a round asked for now
	// ends. Later, those who came together know already.
	err := tx.QueryRow(ctx, `
		SELECT `+rowSQL+`, `+goneSQL+`, `+closedSQL+`,
		       COALESCE(off_at, clock_timestamp()) < CASE WHEN `+core.RoundPlannedSQL+` THEN start_time ELSE start_time + INTERVAL '2 hours' END,
		       clock_timestamp() >= start_time + INTERVAL '2 hours'
		FROM rounds WHERE id = $1 AND `+dueSQL+` FOR NO KEY UPDATE`, id).Scan(append(r.targets(), &gone, &closed, &inTime, &late)...)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return r, due{}, nil
	case err != nil:
		return r, due{}, fmt.Errorf("load due round: %w", err)
	}
	if err := r.count(ctx, tx); err != nil {
		return r, due{}, err
	}
	switch {
	case gone && (inTime || !r.announced):
		return r, due{claim: claimOff, kind: push.RoundCalledOff, to: whoSaidYes, ends: true}, nil
	case gone:
		return r, due{claim: claimOff, ends: true}, nil
	case closed && !r.announced:
		return r, due{claim: claimEnd, kind: push.RoundTooFew, to: everybody, ends: true, late: late}, nil
	case closed:
		return r, due{claim: claimEnd, ends: true}, nil
	case r.in >= r.needed:
		return r, due{claim: claimReminder, kind: push.RoundSoon, to: whoSaidYes}, nil
	}
	return r, due{claim: claimReminder, kind: push.RoundMissing, to: theAsker}, nil
}
