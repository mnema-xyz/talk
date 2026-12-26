package talknotice

import (
	"context"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/db"
)

const (
	// DefaultEmptyFor is how long a Talk must have been empty before a join
	// can start a waiting notice.
	DefaultEmptyFor = 10 * time.Minute
	// DefaultWaitDelay is how long somebody must still be in the Talk after
	// the first join before a waiting notice fires.
	DefaultWaitDelay = 60 * time.Second
	// DefaultOccupyEvery is how often an occupied Talk refreshes talk_occupied.
	DefaultOccupyEvery = time.Minute
	// maxPending bounds the non-blocking presence queue against floods or DB stalls.
	maxPending = 4096
)

// Waiting is one Talk that was empty for EmptyFor and still holds at least one
// countable live member after WaitDelay.
type Waiting struct {
	// ChannelID is the Talk (for a temporary Talk, its lobby).
	ChannelID uuid.UUID
	// StarterID is the member who started the wait, or the earliest remaining
	// countable member if the starter left or turned their switch off.
	StarterID uuid.UUID
	// Members are the countable live members at the moment the wait ended, in
	// join order.
	Members []uuid.UUID
}

// Watcher follows Talk joins and leaves, maintains talk_occupied once a minute
// and invokes OnWaiting when somebody is waiting in a Talk that was empty.
// Everything is quiet while the feature switch is shut.
type Watcher struct {
	DB *db.Pool
	// ActiveMembers returns who holds a live seat in a voice room right now,
	// excluding connections dropped into the grace period. Required.
	ActiveMembers func(channel uuid.UUID) []uuid.UUID
	// VoiceMembers returns everyone listed in a voice room, including seats in
	// grace, so a room is kept tracked while a dropped connection can still
	// reconnect. Optional; nil falls back to ActiveMembers.
	VoiceMembers func(channel uuid.UUID) []uuid.UUID
	// OnWaiting is called when a Talk finishes its waiting delay with at least
	// one countable live member. Nil disables delivery (no push).
	OnWaiting func(ctx context.Context, w Waiting)
	// EmptyFor, WaitDelay and OccupyEvery override the defaults when positive.
	EmptyFor    time.Duration
	WaitDelay   time.Duration
	OccupyEvery time.Duration
	// Now is the clock handed in by tests. When nil, timers use time.Now and
	// talk_occupied uses PostgreSQL's NOW().
	Now func() time.Time

	mu           sync.Mutex
	pending      []presenceEvent
	wake         chan struct{}
	talks        map[uuid.UUID]*watchedTalk
	roomToTarget map[uuid.UUID]uuid.UUID
}

type presenceEvent struct {
	user, room      uuid.UUID
	joined, resumed bool
}

type watchedTalk struct {
	rooms      map[uuid.UUID]struct{}
	order      []uuid.UUID
	starter    uuid.UUID
	fireAt     time.Time
	occupied   bool
	nextOccupy time.Time
}

// NewWatcher readies w for use; Run starts its loop. It panics without DB or
// ActiveMembers.
func NewWatcher(w *Watcher) *Watcher {
	if w == nil || w.DB == nil || w.ActiveMembers == nil {
		panic("talknotice: NewWatcher requires DB and ActiveMembers")
	}
	if w.VoiceMembers == nil {
		w.VoiceMembers = w.ActiveMembers
	}
	if w.EmptyFor <= 0 {
		w.EmptyFor = DefaultEmptyFor
	}
	if w.WaitDelay <= 0 {
		w.WaitDelay = DefaultWaitDelay
	}
	if w.OccupyEvery <= 0 {
		w.OccupyEvery = DefaultOccupyEvery
	}
	w.wake = make(chan struct{}, 1)
	w.talks = map[uuid.UUID]*watchedTalk{}
	w.roomToTarget = map[uuid.UUID]uuid.UUID{}
	return w
}

// OnPresence is the hub's Presence hook. It must not block and does nothing
// while the feature switch is shut.
func (w *Watcher) OnPresence(user, channel uuid.UUID, joined, resumed bool) {
	if !isOpen() {
		return
	}
	w.mu.Lock()
	if len(w.pending) < maxPending {
		w.pending = append(w.pending, presenceEvent{user: user, room: channel, joined: joined, resumed: resumed})
	}
	w.mu.Unlock()
	select {
	case w.wake <- struct{}{}:
	default:
	}
}

// Run processes queued presence events, waiting countdowns and occupancy
// heartbeats until ctx ends.
func (w *Watcher) Run(ctx context.Context) {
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
		timer.Reset(max(next.Sub(w.now()), 0))
		timerCh = timer.C
	}
	for {
		select {
		case <-ctx.Done():
			return
		case <-w.wake:
			rearm(w.Step(ctx))
		case <-timerCh:
			timerCh = nil
			rearm(w.Step(ctx))
		}
	}
}

// Step drains pending presence events and runs any due countdowns or occupancy
// ticks. It returns the next deadline, or zero when idle.
func (w *Watcher) Step(ctx context.Context) time.Time {
	if !isOpen() {
		return time.Time{}
	}
	for _, ev := range w.takePending() {
		if ev.joined {
			w.handleJoin(ctx, ev.user, ev.room, ev.resumed)
		} else {
			w.handleLeave(ctx, ev.user, ev.room)
		}
	}
	w.advanceTimers(ctx)
	return w.nextWake()
}

func (w *Watcher) now() time.Time {
	if w.Now != nil {
		return w.Now()
	}
	return time.Now()
}

func (w *Watcher) dbNow() *time.Time {
	if w.Now == nil {
		return nil
	}
	t := w.Now()
	return &t
}

func (w *Watcher) takePending() []presenceEvent {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.pending) == 0 {
		return nil
	}
	out := w.pending
	w.pending = nil
	return out
}

func (w *Watcher) handleJoin(ctx context.Context, user, room uuid.UUID, resumed bool) {
	ok, err := countableMembers(ctx, w.DB, []uuid.UUID{user})
	if err != nil {
		slog.Warn("talk notice: check member", "err", err)
		return
	}
	if !ok[user] {
		return
	}
	target, valid, err := resolveTalk(ctx, w.DB, room)
	if err != nil {
		slog.Warn("talk notice: resolve talk", "channel", room, "err", err)
		return
	}
	if !valid {
		return
	}
	t := w.talkFor(target, room, user)
	now := w.now()
	if resumed {
		w.markResumed(ctx, target, t, now)
		return
	}
	if !t.fireAt.IsZero() || t.occupied {
		return
	}
	empty, err := wasEmptyFor(ctx, w.DB, target, w.dbNow(), w.EmptyFor)
	if err != nil {
		slog.Warn("talk notice: check occupied", "channel", target, "err", err)
		return
	}
	if empty {
		t.starter = user
		t.fireAt = now.Add(w.WaitDelay)
		t.nextOccupy = time.Time{} // a heartbeat left over must not end the countdown early
		return
	}
	t.occupied = true
	t.nextOccupy = now.Add(w.OccupyEvery)
}

func (w *Watcher) markResumed(ctx context.Context, target uuid.UUID, t *watchedTalk, now time.Time) {
	exists, err := writeOccupied(ctx, w.DB, target, w.dbNow())
	if err != nil {
		slog.Warn("talk notice: write occupied on resume", "channel", target, "err", err)
	} else if !exists {
		w.forgetTarget(target, t)
		return
	}
	t.occupied = true
	t.nextOccupy = now.Add(w.OccupyEvery)
}

func (w *Watcher) handleLeave(ctx context.Context, user, room uuid.UUID) {
	target, ok := w.roomToTarget[room]
	if !ok {
		return
	}
	t := w.talks[target]
	if len(w.VoiceMembers(room)) == 0 {
		delete(t.rooms, room)
		delete(w.roomToTarget, room)
	}
	if !w.liveInTarget(t)[user] {
		t.order = slices.DeleteFunc(t.order, func(id uuid.UUID) bool { return id == user })
	}
	if !t.fireAt.IsZero() {
		if members, err := w.activeCountable(ctx, t); err == nil && len(members) == 0 {
			t.fireAt = time.Time{}
			t.starter = uuid.Nil
		}
	}
	if len(t.rooms) == 0 {
		delete(w.talks, target)
	}
}
