package round

import (
	"context"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// MaxIn bounds how many members can say yes to one round.
const MaxIn = 100

// answerPermissions is what answering needs, as for a vote in a poll: a
// member in a timeout or with rules to accept cannot answer either.
const answerPermissions = perm.ViewChannel | perm.AddReactions

// Tally is how a round stands after an answer.
type Tally struct {
	// In is how many said yes, the asker not counted.
	In     int
	Needed int
	// Announce is true for the one answer that made the round enough for the
	// first time, and so told those who are in.
	Announce bool
}

// Answer says yes to the round on a message of the channel, or takes the yes
// back. Saying the same twice changes nothing.
func (s *Service) Answer(ctx context.Context, user *auth.User, channel, message uuid.UUID, in bool) (Tally, error) {
	if err := s.Perms.RequireChannel(ctx, user.Subject(), channel, answerPermissions); err != nil {
		return Tally{}, err
	}
	if err := requireMember(ctx, s.DB, user.ID); err != nil {
		return Tally{}, err
	}
	snap, err := s.Perms.Snapshot(ctx) // before the transaction: it may need a connection
	if err != nil {
		return Tally{}, err
	}
	var t Tally
	var n news
	err = pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		r, on, err := lock(ctx, tx, channel, message)
		switch {
		case err != nil:
			return err
		case !on:
			return errOver
		case r.asker == user.ID:
			return errOwnRound
		}
		if err := r.record(ctx, tx, user.ID, in); err != nil {
			return err
		}
		t = Tally{In: r.in, Needed: r.needed, Announce: !r.announced && r.in >= r.needed}
		if t.Announce {
			n, err = r.claimReady(ctx, tx, snap, everybody)
		}
		return err
	})
	if err != nil {
		return Tally{}, err
	}
	s.tell(ctx, n)
	return t, nil
}

// record stores the answer and counts anew.
func (r *row) record(ctx context.Context, tx pgx.Tx, user uuid.UUID, in bool) error {
	var err error
	if in {
		_, err = tx.Exec(ctx, `INSERT INTO round_answers (round_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, r.id, user)
	} else {
		_, err = tx.Exec(ctx, `DELETE FROM round_answers WHERE round_id = $1 AND user_id = $2`, r.id, user)
	}
	if err != nil {
		return fmt.Errorf("store round answer: %w", err)
	}
	if err := r.count(ctx, tx); err != nil {
		return err
	}
	// Only a new yes can pass the bound; the error takes it back.
	if r.in > MaxIn && in {
		return errFull
	}
	return nil
}
