package talknotice

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/push"
)

const (
	// DefaultRetryEvery is how long the notice worker waits before trying
	// addIfRoom again when the push send queue is more than half full.
	DefaultRetryEvery = 5 * time.Second
	// DefaultNoticeLife is how long a notice keeps retrying when the queue is full.
	DefaultNoticeLife = push.TalkNoticeTTL
	// maxPendingJobs bounds the notice worker's in-memory queue.
	maxPendingJobs = 1024
)

// Pusher delivers one Talk notice push through addIfRoom and checks whether a
// member's presence or Talk mute silences notices. *push.Service implements it.
type Pusher interface {
	EventQuiet(ctx context.Context, userID uuid.UUID, channelID *uuid.UUID) (bool, error)
	TryTalkNotice(ctx context.Context, n push.TalkNotice, accept func() (bool, error)) (queued, retry bool, err error)
}

// Sender runs on one goroutine, decides with mayTell who may be told when a
// Talk has waiting members, claims told_at and started_at atomically before
// sending, and retries through addIfRoom until the 10-minute lifetime ends.
type Sender struct {
	DB    *db.Pool
	Perms *perm.Service
	Push  Pusher
	// VoiceMembers returns everyone seated in a Talk right now (for user_limit).
	VoiceMembers func(channel uuid.UUID) []uuid.UUID
	// InAnyTalk reports whether user holds a seat in any Talk right now.
	InAnyTalk func(user uuid.UUID) bool
	// Now is the clock handed in by tests. Nil uses time.Now and DB NOW().
	Now func() time.Time
	// RetryEvery and NoticeLife override the defaults when positive.
	RetryEvery time.Duration
	NoticeLife time.Duration

	mu       sync.Mutex
	incoming []Waiting
	wake     chan struct{}
	jobs     []*noticeJob
}

type noticeJob struct {
	waiting        Waiting
	recipients     []uuid.UUID
	loaded         bool
	starterClaimed bool
	expiresAt      time.Time
	nextTry        time.Time
}

// NewSender readies s for use; Run starts its single worker goroutine.
func NewSender(s *Sender) *Sender {
	if s == nil || s.DB == nil || s.Perms == nil || s.Push == nil || s.VoiceMembers == nil || s.InAnyTalk == nil {
		panic("talknotice: NewSender requires DB, Perms, Push, VoiceMembers and InAnyTalk")
	}
	if s.RetryEvery <= 0 {
		s.RetryEvery = DefaultRetryEvery
	}
	if s.NoticeLife <= 0 {
		s.NoticeLife = DefaultNoticeLife
	}
	s.wake = make(chan struct{}, 1)
	return s
}

// Enqueue hands a Waiting event from the watcher to the notice worker without
// blocking. Does nothing while the feature switch is shut.
func (s *Sender) Enqueue(_ context.Context, w Waiting) {
	if !isOpen() || len(w.Members) == 0 {
		return
	}
	s.mu.Lock()
	if len(s.incoming) < maxPendingJobs {
		s.incoming = append(s.incoming, w)
	}
	s.mu.Unlock()
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

// Run processes queued waiting notices and retries them until ctx ends.
func (s *Sender) Run(ctx context.Context) {
	timer := time.NewTimer(time.Hour)
	timer.Stop()
	defer timer.Stop()
	var timerCh <-chan time.Time
	rearm := func(next time.Time) {
		timer.Stop()
		if next.IsZero() {
			timerCh = nil
			return
		}
		timer.Reset(max(next.Sub(s.now()), 0))
		timerCh = timer.C
	}
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.wake:
			rearm(s.Step(ctx))
		case <-timerCh:
			timerCh = nil
			rearm(s.Step(ctx))
		}
	}
}

// Step drains newly queued waiting notices and attempts any due deliveries. It
// returns the next retry time, or zero when idle.
func (s *Sender) Step(ctx context.Context) time.Time {
	if !isOpen() {
		return time.Time{}
	}
	now := s.now()
	for _, w := range s.takeIncoming() {
		if len(s.jobs) < maxPendingJobs {
			s.jobs = append(s.jobs, &noticeJob{waiting: w, expiresAt: now.Add(s.NoticeLife)})
		}
	}
	kept := s.jobs[:0]
	for _, j := range s.jobs {
		if !now.Before(j.expiresAt) {
			continue
		}
		if j.nextTry.IsZero() || !now.Before(j.nextTry) {
			s.processJob(ctx, j, now)
		}
		if len(j.recipients) > 0 && now.Before(j.expiresAt) {
			kept = append(kept, j)
		}
	}
	s.jobs = kept
	return s.nextWake()
}

func (s *Sender) processJob(ctx context.Context, j *noticeJob, now time.Time) {
	if !j.loaded {
		ids, err := belledMembers(ctx, s.DB, j.waiting.ChannelID)
		if err != nil {
			slog.Warn("talk notice: load belled members", "channel", j.waiting.ChannelID, "err", err)
			return
		}
		j.recipients = ids
		j.loaded = true
	}
	var retry []uuid.UUID
	for _, member := range j.recipients {
		needRetry, err := s.deliverOne(ctx, member, j, now)
		if err != nil {
			slog.Warn("talk notice: deliver", "channel", j.waiting.ChannelID, "err", err)
			continue
		}
		if needRetry {
			retry = append(retry, member)
		}
	}
	j.recipients = retry
	if len(retry) > 0 {
		j.nextTry = now.Add(s.RetryEvery)
	}
}

func (s *Sender) deliverOne(ctx context.Context, member uuid.UUID, j *noticeJob, now time.Time) (bool, error) {
	w := j.waiting
	plan, ok, err := s.mayTell(ctx, s.DB, member, w.ChannelID, w.StarterID, j.starterClaimed, w.Members)
	if err != nil || !ok {
		return false, err
	}
	notice := push.TalkNotice{
		User:        member,
		ChannelID:   w.ChannelID,
		ChannelName: plan.channelName,
		ChannelSlug: plan.channelSlug,
		Names:       plan.names,
		At:          now,
		TTL:         j.expiresAt.Sub(now),
	}
	_, retry, err := s.Push.TryTalkNotice(ctx, notice, func() (bool, error) {
		return s.claimIfAllowed(ctx, member, j, plan.names)
	})
	return retry, err
}

// claimIfAllowed re-runs mayTell inside a transaction and atomically claims
// started_at (once per notice) and told_at (once per recipient) via
// UPDATE ... RETURNING before the push enters addIfRoom.
func (s *Sender) claimIfAllowed(ctx context.Context, member uuid.UUID, j *noticeJob, planned []push.TalkNoticePerson) (bool, error) {
	w := j.waiting
	// Re-run mayTell before taking the transaction so EventQuiet and
	// Perms.Snapshot never take a second pool connection while tx holds one.
	fresh, ok, err := s.mayTell(ctx, s.DB, member, w.ChannelID, w.StarterID, j.starterClaimed, w.Members)
	if err != nil || !ok || !slices.Equal(fresh.names, planned) {
		return false, err
	}
	var claimed bool
	err = pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		ok, err := s.claimInTx(ctx, tx, member, j, planned)
		if err != nil {
			return err
		}
		if !ok {
			return errSkipClaim
		}
		claimed = true
		return nil
	})
	if errors.Is(err, errSkipClaim) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if claimed {
		j.starterClaimed = true
	}
	return claimed, nil
}

func (s *Sender) claimInTx(ctx context.Context, tx pgx.Tx, member uuid.UUID, j *noticeJob, planned []push.TalkNoticePerson) (bool, error) {
	w := j.waiting
	if _, err := tx.Exec(ctx, `SELECT 1 FROM users WHERE id = $1 AND NOT is_guest FOR NO KEY UPDATE`, member); err != nil {
		return false, err
	}
	names, err := visibleWaitingNames(ctx, tx, member, w.Members)
	if err != nil || !slices.Equal(names, planned) {
		return false, err
	}
	if !j.starterClaimed {
		if ok, err := claimStarter(ctx, tx, w.StarterID, s.dbNow()); err != nil || !ok {
			return false, err
		}
	}
	return claimRecipient(ctx, tx, member, w.ChannelID, s.dbNow())
}

var errSkipClaim = errors.New("talknotice: claim refused")

func belledMembers(ctx context.Context, q db.Querier, talk uuid.UUID) ([]uuid.UUID, error) {
	rows, err := q.Query(ctx, `
		SELECT n.user_id
		FROM talk_notices n
		JOIN users u ON u.id = n.user_id
		WHERE n.channel_id = $1 AND n.bell AND NOT u.is_guest AND NOT u.is_bot AND u.deleted_at IS NULL
		ORDER BY n.user_id`, talk)
	if err != nil {
		return nil, fmt.Errorf("list belled members: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, fmt.Errorf("list belled members: %w", err)
	}
	return ids, nil
}

func claimStarter(ctx context.Context, q db.Querier, starter uuid.UUID, now *time.Time) (bool, error) {
	var id uuid.UUID
	err := q.QueryRow(ctx, `
		INSERT INTO talk_notice_prefs (user_id, started_at)
		SELECT u.id, COALESCE($2::timestamptz, NOW())
		FROM users u
		WHERE u.id = $1 AND NOT u.is_guest AND NOT u.is_bot AND u.deleted_at IS NULL AND ($4 OR EXISTS (SELECT 1 FROM talk_notice_prefs p WHERE p.user_id = u.id AND p.may_be_named))
		ON CONFLICT (user_id) DO UPDATE
		  SET started_at = EXCLUDED.started_at
		  WHERE talk_notice_prefs.may_be_named
		    AND (talk_notice_prefs.started_at IS NULL
		         OR talk_notice_prefs.started_at <= EXCLUDED.started_at - make_interval(secs => $3))
		RETURNING user_id`, starter, now, DefaultStartCooldown.Seconds(), namedByDefault).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("claim talk notice starter: %w", err)
	}
	return true, nil
}

func claimRecipient(ctx context.Context, q db.Querier, member, talk uuid.UUID, now *time.Time) (bool, error) {
	var at time.Time
	err := q.QueryRow(ctx, `
		UPDATE talk_notices n
		SET told_at = COALESCE($3::timestamptz, NOW())
		WHERE n.user_id = $1
		  AND n.channel_id = $2
		  AND n.bell
		  AND (n.told_at IS NULL OR n.told_at <= COALESCE($3::timestamptz, NOW()) - make_interval(secs => $4))
		  AND (SELECT COUNT(*) FROM talk_notices o
		       WHERE o.user_id = $1
		         AND o.told_at > COALESCE($3::timestamptz, NOW()) - make_interval(secs => $4)) < $5
		RETURNING n.told_at`,
		member, talk, now, DefaultTellCooldown.Seconds(), DefaultMaxToldPerWindow,
	).Scan(&at)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("claim talk notice recipient: %w", err)
	}
	return true, nil
}

func (s *Sender) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

func (s *Sender) dbNow() *time.Time {
	if s.Now == nil {
		return nil
	}
	t := s.Now()
	return &t
}

func (s *Sender) takeIncoming() []Waiting {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.incoming) == 0 {
		return nil
	}
	out := s.incoming
	s.incoming = nil
	return out
}

func (s *Sender) nextWake() time.Time {
	var next time.Time
	for _, j := range s.jobs {
		if !j.nextTry.IsZero() && (next.IsZero() || j.nextTry.Before(next)) {
			next = j.nextTry
		}
	}
	return next
}
