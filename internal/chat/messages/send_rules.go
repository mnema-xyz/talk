package messages

import (
	"context"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/chat/mentions"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/worker"
)

// sendRules is what the author's permissions mean for one new message. The
// gate decides them before the insert, the insert applies them in its
// transaction.
type sendRules struct {
	// SlowModeExempt is set for an author who may manage messages in the
	// channel: neither slow mode nor a locked post holds them back.
	SlowModeExempt bool
	// NewMemberWait is how long the author still waits as a new member before
	// they may write first in a conversation (raid protection); zero: not at all.
	NewMemberWait time.Duration
	// Mentions limits whom the message notifies.
	Mentions mentions.MentionPolicy
	// GuestLink is the link of an author who is a guest: slow mode counts its
	// guests as one author, or ten of them would have ten turns.
	GuestLink uuid.UUID
}

// rulesFrom reads the rules from the context values that the entry points
// outside Service.Post still use (uploads, forwards, forum posts, polls,
// invitations, webhooks, interaction responses). Service.Post passes them as a value and
// reads none of these.
func rulesFrom(ctx context.Context) sendRules {
	return sendRules{SlowModeExempt: slowModeExempt(ctx), NewMemberWait: newMemberWriteWait(ctx), Mentions: mentions.PolicyFrom(ctx)}
}

type newMemberWriteWaitKey struct{}

// withNewMemberWriteWait carries how long the author still waits as a new
// member before they may write (raid protection); zero: not at all.
func withNewMemberWriteWait(ctx context.Context, wait time.Duration) context.Context {
	return context.WithValue(ctx, newMemberWriteWaitKey{}, wait)
}

func newMemberWriteWait(ctx context.Context) time.Duration {
	v, _ := ctx.Value(newMemberWriteWaitKey{}).(time.Duration)
	return v
}

type slowModeExemptKey struct{}

// WithSlowModeExempt marks a request whose author is not held back by slow
// mode (they may manage messages in the channel).
func WithSlowModeExempt(ctx context.Context, exempt bool) context.Context {
	return context.WithValue(ctx, slowModeExemptKey{}, exempt)
}

func slowModeExempt(ctx context.Context) bool {
	v, _ := ctx.Value(slowModeExemptKey{}).(bool)
	return v
}

// enforceSlowMode refuses a message that comes too soon after the author's
// last one in the channel and otherwise records this post as the last one.
// The time of the last post lives in its own table, so deleting a message does
// not reset the wait, and the upsert runs in the insert's transaction: its row
// lock makes a concurrent post wait and then see the new time, so two requests
// cannot both slip through the same gap.
func enforceSlowMode(ctx context.Context, tx pgx.Tx, channelID, userID uuid.UUID, seconds int) error {
	if seconds == 0 {
		return nil
	}
	tag, err := tx.Exec(ctx, `
		INSERT INTO slow_mode_posts (channel_id, user_id, last_post_at) VALUES ($1, $2, clock_timestamp())
		ON CONFLICT (channel_id, user_id) DO UPDATE SET last_post_at = clock_timestamp()
		WHERE slow_mode_posts.last_post_at + make_interval(secs => $3) <= clock_timestamp()`,
		channelID, userID, float64(seconds))
	if err != nil {
		return fmt.Errorf("record post for slow mode: %w", err)
	}
	if tag.RowsAffected() == 1 {
		return nil
	}
	var wait float64
	if err := tx.QueryRow(ctx, `
		SELECT EXTRACT(EPOCH FROM (last_post_at + make_interval(secs => $3) - clock_timestamp()))
		FROM slow_mode_posts WHERE channel_id = $1 AND user_id = $2`, channelID, userID, float64(seconds)).Scan(&wait); err != nil {
		return fmt.Errorf("check slow mode: %w", err)
	}
	return slowModeError(wait)
}

func slowModeError(wait float64) error {
	wait = math.Max(wait, 0.001)
	return &httpx.APIError{
		Status: http.StatusTooManyRequests, Code: httpx.CodeRateLimited, RetryAfter: time.Duration(wait * float64(time.Second)),
		Message: fmt.Sprintf("slow mode: wait %d s before posting again", int(math.Ceil(wait))),
	}
}

// enforceSlowModeOfLink refuses a guest while another guest of the same link
// has posted within the channel's slow mode. The channel row is locked, so the
// posts of one channel come here one after the other.
func enforceSlowModeOfLink(ctx context.Context, tx pgx.Tx, channelID, link uuid.UUID, seconds int) error {
	if seconds == 0 || link == uuid.Nil {
		return nil
	}
	var wait float64
	if err := tx.QueryRow(ctx, `
		SELECT COALESCE(EXTRACT(EPOCH FROM (MAX(s.last_post_at) + make_interval(secs => $3) - clock_timestamp())), 0)
		FROM slow_mode_posts s JOIN guests g ON g.user_id = s.user_id
		WHERE s.channel_id = $1 AND g.link_id = $2`, channelID, link, float64(seconds)).Scan(&wait); err != nil {
		return fmt.Errorf("check slow mode of a guest link: %w", err)
	}
	if wait <= 0 {
		return nil
	}
	return slowModeError(wait)
}

// PruneSlowMode forgets post times older than the longest slow mode: they can
// no longer hold anybody back.
func PruneSlowMode(ctx context.Context, q db.Querier) (int64, error) {
	tag, err := q.Exec(ctx, `DELETE FROM slow_mode_posts WHERE last_post_at < clock_timestamp() - make_interval(secs => $1)`, float64(core.MaxSlowModeSeconds))
	return tag.RowsAffected(), err
}

// RunSlowModePrune prunes slow mode post times and old send nonces every
// interval until ctx ends.
func RunSlowModePrune(ctx context.Context, q db.Querier, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			worker.Tick(worker.JobSlowMode, func() error {
				_, err := PruneSlowMode(ctx, q)
				if err == nil {
					_, err = PruneNonces(ctx, q)
				}
				if err != nil && ctx.Err() == nil {
					slog.Warn("slow mode prune failed", "err", err)
				}
				return worker.IgnoreDone(ctx, err)
			})
		}
	}
}
