package round

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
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
	// first time: whoever gets it tells the others, nobody else ever does.
	Announce bool
}

// row is what the round of a request looks like, with its row locked.
type row struct {
	id            uuid.UUID
	asker         uuid.UUID
	needed        int
	announced, on bool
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
	var t Tally
	err := pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		r, err := lock(ctx, tx, channel, message)
		switch {
		case err != nil:
			return err
		case !r.on:
			return errOver
		case r.asker == user.ID:
			return errOwnRound
		}
		t, err = record(ctx, tx, r, user.ID, in)
		return err
	})
	if err != nil {
		return Tally{}, err
	}
	return t, nil
}

// lock reads the round and holds its row until the commit, so the answers of
// one round are counted one after the other and only one of them finds it
// newly enough.
func lock(ctx context.Context, tx pgx.Tx, channel, message uuid.UUID) (row, error) {
	var r row
	err := tx.QueryRow(ctx, `
		SELECT id, created_by, needed, ready_at IS NOT NULL, `+core.RoundOpenSQL+`
		FROM rounds WHERE message_id = $1 AND channel_id = $2 FOR NO KEY UPDATE`, message, channel).
		Scan(&r.id, &r.asker, &r.needed, &r.announced, &r.on)
	if errors.Is(err, pgx.ErrNoRows) {
		return r, errNotFound
	}
	if err != nil {
		return r, fmt.Errorf("load round: %w", err)
	}
	return r, nil
}

// record stores the answer, counts anew and claims the announcement.
func record(ctx context.Context, tx pgx.Tx, r row, user uuid.UUID, in bool) (Tally, error) {
	t := Tally{Needed: r.needed}
	var err error
	if in {
		_, err = tx.Exec(ctx, `INSERT INTO round_answers (round_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, r.id, user)
	} else {
		_, err = tx.Exec(ctx, `DELETE FROM round_answers WHERE round_id = $1 AND user_id = $2`, r.id, user)
	}
	if err != nil {
		return t, fmt.Errorf("store round answer: %w", err)
	}
	if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM round_answers WHERE round_id = $1`, r.id).Scan(&t.In); err != nil {
		return t, fmt.Errorf("count round answers: %w", err)
	}
	// Only a new yes can pass the bound; the error takes it back.
	if t.In > MaxIn && in {
		return t, errFull
	}
	if r.announced || t.In < r.needed {
		return t, nil
	}
	if _, err := tx.Exec(ctx, `UPDATE rounds SET ready_at = clock_timestamp() WHERE id = $1`, r.id); err != nil {
		return t, fmt.Errorf("claim round announcement: %w", err)
	}
	t.Announce = true
	return t, nil
}
