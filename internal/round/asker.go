package round

import (
	"context"
	"fmt"
	"log/slog"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// GoAhead has the asker go ahead with who is in: those are enough from now
// on, so needed falls to their number. It announces the round unless that
// happened before. With nobody in there is nobody to go ahead with, and the
// announcement is still to come.
func (s *Service) GoAhead(ctx context.Context, user *auth.User, channel, message uuid.UUID) error {
	snap, err := s.Perms.Snapshot(ctx)
	if err != nil {
		return err
	}
	var n news
	err = s.asAsker(ctx, user, channel, message, answerPermissions, func(tx pgx.Tx, r row) error {
		if err := r.count(ctx, tx); err != nil {
			return err
		}
		if r.in == 0 {
			return errNobodyIn
		}
		if _, err := tx.Exec(ctx, `UPDATE rounds SET needed = LEAST(needed, $2::int) WHERE id = $1`, r.id, r.in); err != nil {
			return fmt.Errorf("go ahead with a round: %w", err)
		}
		if r.announced {
			return nil
		}
		var err error
		n, err = r.claimReady(ctx, tx, snap, whoSaidYes) // not to the asker, who did it
		return err
	})
	if err != nil {
		return err
	}
	s.tell(ctx, n)
	return nil
}

// CallOff has the asker call the round off and tells those who are in. Looking
// at the channel is enough: also a member in a timeout can say that nothing
// comes of it.
func (s *Service) CallOff(ctx context.Context, user *auth.User, channel, message uuid.UUID) error {
	var id uuid.UUID
	err := s.asAsker(ctx, user, channel, message, perm.ViewChannel, func(tx pgx.Tx, r row) error {
		id = r.id
		if _, err := tx.Exec(ctx, `UPDATE rounds SET off_at = clock_timestamp() WHERE id = $1`, r.id); err != nil {
			return fmt.Errorf("call off a round: %w", err)
		}
		return nil
	})
	if err != nil {
		return err
	}
	// It is off. Were telling them to fail here, the next tick does it.
	if _, err := s.settle(context.WithoutCancel(ctx), id); err != nil {
		slog.Warn("round called off, told with the next tick", "round_id", id, "err", err)
	}
	return nil
}

// asAsker runs do on the open round of the message, with its row locked, when
// user asked it.
func (s *Service) asAsker(ctx context.Context, user *auth.User, channel, message uuid.UUID, need perm.Set, do func(pgx.Tx, row) error) error {
	if err := s.Perms.RequireChannel(ctx, user.Subject(), channel, need); err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		r, on, err := lock(ctx, tx, channel, message)
		switch {
		case err != nil:
			return err
		case r.asker != user.ID:
			return errNotAsker
		case !on:
			return errOver
		}
		return do(tx, r)
	})
}
