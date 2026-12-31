package round

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/push"
	"github.com/mnema-xyz/talk/v4/internal/safego"
	"github.com/mnema-xyz/talk/v4/internal/sysnotice"
)

// A round tells people something at three moments, each claimed once in a
// column of its row (ready_at, reminded_at, ended_at) in the transaction that
// finds out. What is told is worked out in that transaction (compose), and
// goes out after its commit (tell). So a push that a stopping server did not
// get out is lost and none is ever sent twice.

// pushLimit bounds the pushes about one moment of a round, for up to MaxIn
// members one after the other.
const pushLimit = 2 * time.Minute

// Pusher sends a push about a round to one member; it holds it back while
// they want quiet. *push.Service implements it.
type Pusher interface {
	SendRound(ctx context.Context, user uuid.UUID, r push.Round) error
}

// news is what is told about one moment of a round, and to whom.
type news struct {
	round push.Round
	to    []uuid.UUID
	// talk is where it happens, talkName its name: only for who may see it.
	talk     *uuid.UUID
	talkName string
	snap     *perm.Snapshot
	// noticed: the members were also written a system notice.
	noticed bool
	// late: too late for a push.
	late bool
}

// crowd is which of the people of a round are told. Nobody is told what they
// did themselves.
type crowd int

const (
	whoSaidYes crowd = iota
	theAsker
	everybody
)

// compose works out what is told about r and to whom, and writes the system
// notices that go with it.
func (r row) compose(ctx context.Context, tx pgx.Tx, snap *perm.Snapshot, kind push.RoundKind, to crowd) (news, error) {
	n := news{snap: snap, talk: r.talk, round: push.Round{Kind: kind, ID: r.id, ChannelID: r.channel, MessageID: r.message, Start: r.start}}
	err := tx.QueryRow(ctx, `SELECT COALESCE((SELECT content FROM messages WHERE id = $1), ''), COALESCE((SELECT name FROM channels WHERE id = $2), '')`,
		r.message, r.talk).Scan(&n.round.Question, &n.talkName)
	if err != nil {
		return n, fmt.Errorf("load the question of a round: %w", err)
	}
	if n.to, err = r.audience(ctx, tx, snap, to); err != nil {
		return n, err
	}
	switch kind {
	case push.RoundReady:
		n.noticed, err = true, sysnotice.WriteRound(ctx, tx, sysnotice.KindRoundReady, r.id, n.to)
	case push.RoundTooFew, push.RoundCalledOff:
		n.noticed, err = true, sysnotice.WriteRound(ctx, tx, sysnotice.KindRoundOff, r.id, n.to)
	}
	return n, err
}

// audience is who of the crowd is told. Left out is who cannot sign in, who blocked the asker or was blocked by them, and
// who may not see the channel any more. When the channel itself is gone its
// permissions are too, and everybody who said yes hears that nothing comes of
// it; no word of the round is left to tell them.
func (r row) audience(ctx context.Context, tx pgx.Tx, snap *perm.Snapshot, to crowd) ([]uuid.UUID, error) {
	rows, err := tx.Query(ctx, `
		SELECT u.id FROM users u
		WHERE (($3 AND u.id = $2) OR ($4 AND EXISTS (SELECT 1 FROM round_answers a WHERE a.round_id = $1 AND a.user_id = u.id)))
		  AND u.disabled_at IS NULL AND NOT u.is_bot AND NOT u.is_guest
		  AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE (b.blocker_id = u.id AND b.blocked_id = $2) OR (b.blocker_id = $2 AND b.blocked_id = u.id))
		ORDER BY u.id`, r.id, r.asker, to != whoSaidYes, to != theAsker)
	if err != nil {
		return nil, fmt.Errorf("load who hears of a round: %w", err)
	}
	all, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, fmt.Errorf("load who hears of a round: %w", err)
	}
	told := all[:0]
	for _, id := range all {
		if r.channel == nil || snap.Channel(perm.Subject{ID: id}, *r.channel).Has(perm.ViewChannel) {
			told = append(told, id)
		}
	}
	return told, nil
}

// tell sends the news once they are stored: at once to open apps, and the
// pushes, which can be slow, in the background.
func (s *Service) tell(ctx context.Context, n news) {
	if n.noticed {
		sysnotice.Changed(s.Events, n.to)
	}
	if s.Push == nil || n.late || len(n.to) == 0 {
		return
	}
	bg := context.WithoutCancel(ctx)
	safego.GoWaited(&s.pushes, "round_push", safego.Abandon, func() {
		bg, cancel := context.WithTimeout(bg, pushLimit)
		defer cancel()
		for _, id := range n.to {
			r := n.round
			if n.talk != nil && n.snap.Channel(perm.Subject{ID: id}, *n.talk).Has(perm.ViewChannel) {
				r.Talk = n.talkName
			}
			if err := s.Push.SendRound(bg, id, r); err != nil {
				slog.Warn("push about a round not sent", "round_id", r.ID, "user_id", id, "err", err)
			}
		}
	})
}

// Wait blocks until the pushes started so far are handed over (tests).
func (s *Service) Wait() { s.pushes.Wait() }
