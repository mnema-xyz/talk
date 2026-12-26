package talknotice

import (
	"bytes"
	"context"
	"log/slog"
	"slices"
	"time"

	"github.com/google/uuid"
)

func (w *Watcher) advanceTimers(ctx context.Context) {
	now := w.now()
	targets := make([]uuid.UUID, 0, len(w.talks))
	for id := range w.talks {
		targets = append(targets, id)
	}
	for _, target := range targets {
		t := w.talks[target]
		if !t.fireAt.IsZero() && !now.Before(t.fireAt) {
			w.fireCountdown(ctx, target, t, now)
		} else if !t.nextOccupy.IsZero() && !now.Before(t.nextOccupy) {
			w.tickOccupy(ctx, target, t, now)
		}
	}
}

func (w *Watcher) fireCountdown(ctx context.Context, target uuid.UUID, t *watchedTalk, now time.Time) {
	starter := t.starter
	t.fireAt = time.Time{}
	t.starter = uuid.Nil
	members, err := w.activeCountable(ctx, t)
	if err != nil {
		slog.Warn("talk notice: load waiting members", "channel", target, "err", err)
		return
	}
	if len(members) == 0 {
		w.pruneTarget(target, t)
		return
	}
	exists, err := writeOccupied(ctx, w.DB, target, w.dbNow())
	if err != nil {
		slog.Warn("talk notice: write occupied", "channel", target, "err", err)
		return
	}
	if !exists {
		w.forgetTarget(target, t)
		return
	}
	t.occupied = true
	t.nextOccupy = now.Add(w.OccupyEvery)
	if !slices.Contains(members, starter) {
		starter = members[0]
	}
	if w.OnWaiting != nil {
		w.OnWaiting(ctx, Waiting{ChannelID: target, StarterID: starter, Members: members})
	}
}

func (w *Watcher) tickOccupy(ctx context.Context, target uuid.UUID, t *watchedTalk, now time.Time) {
	members, err := w.activeCountable(ctx, t)
	if err != nil {
		slog.Warn("talk notice: load occupied members", "channel", target, "err", err)
		t.nextOccupy = now.Add(w.OccupyEvery)
		return
	}
	if len(members) == 0 {
		t.occupied = false
		w.pruneTarget(target, t)
		if _, kept := w.talks[target]; kept {
			t.nextOccupy = now.Add(w.OccupyEvery)
		}
		return
	}
	exists, err := writeOccupied(ctx, w.DB, target, w.dbNow())
	if err != nil {
		slog.Warn("talk notice: refresh occupied", "channel", target, "err", err)
		t.nextOccupy = now.Add(w.OccupyEvery)
		return
	}
	if !exists {
		w.forgetTarget(target, t)
		return
	}
	t.occupied = true
	t.nextOccupy = now.Add(w.OccupyEvery)
}

func (w *Watcher) talkFor(target, room, user uuid.UUID) *watchedTalk {
	t := w.talks[target]
	if t == nil {
		t = &watchedTalk{rooms: map[uuid.UUID]struct{}{}}
		w.talks[target] = t
	}
	t.rooms[room] = struct{}{}
	w.roomToTarget[room] = target
	if !slices.Contains(t.order, user) {
		t.order = append(t.order, user)
	}
	return t
}

func (w *Watcher) liveInTarget(t *watchedTalk) map[uuid.UUID]bool {
	out := map[uuid.UUID]bool{}
	for room := range t.rooms {
		for _, id := range w.ActiveMembers(room) {
			out[id] = true
		}
	}
	return out
}

func (w *Watcher) activeCountable(ctx context.Context, t *watchedTalk) ([]uuid.UUID, error) {
	live := w.liveInTarget(t)
	if len(live) == 0 {
		return nil, nil
	}
	ids := make([]uuid.UUID, 0, len(live))
	for id := range live {
		ids = append(ids, id)
	}
	ok, err := countableMembers(ctx, w.DB, ids)
	if err != nil {
		return nil, err
	}
	if len(ok) == 0 {
		return nil, nil
	}
	return orderMembers(t.order, ok), nil
}

func orderMembers(seen []uuid.UUID, ok map[uuid.UUID]bool) []uuid.UUID {
	out := make([]uuid.UUID, 0, len(ok))
	added := make(map[uuid.UUID]bool, len(ok))
	for _, id := range seen {
		if ok[id] && !added[id] {
			out = append(out, id)
			added[id] = true
		}
	}
	var rest []uuid.UUID
	for id := range ok {
		if !added[id] {
			rest = append(rest, id)
		}
	}
	slices.SortFunc(rest, func(a, b uuid.UUID) int { return bytes.Compare(a[:], b[:]) })
	return append(out, rest...)
}

func (w *Watcher) pruneTarget(target uuid.UUID, t *watchedTalk) {
	for room := range t.rooms {
		if len(w.VoiceMembers(room)) == 0 {
			delete(t.rooms, room)
			delete(w.roomToTarget, room)
		}
	}
	if len(t.rooms) == 0 {
		delete(w.talks, target)
	}
}

func (w *Watcher) forgetTarget(target uuid.UUID, t *watchedTalk) {
	for room := range t.rooms {
		delete(w.roomToTarget, room)
	}
	delete(w.talks, target)
}

func (w *Watcher) nextWake() time.Time {
	var next time.Time
	pick := func(at time.Time) {
		if !at.IsZero() && (next.IsZero() || at.Before(next)) {
			next = at
		}
	}
	for _, t := range w.talks {
		pick(t.fireAt)
		pick(t.nextOccupy)
	}
	return next
}
