package guest

import (
	"context"
	"fmt"
	"log/slog"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// No code that takes a right away or deletes a channel, a post or an account
// knows guests. Their rights are gone with it at once (perm.Snapshot.Guest);
// the visits are ended here.

// sweepEvery is how often all visits are looked at, questionsEvery how often
// the questions of people who wait.
const (
	sweepEvery     = time.Minute
	questionsEvery = 5 * time.Second
)

// endings are visits that somebody wants to be ended, until it is done. They
// outlast a database that does not answer. From the moment one is here the
// visit is over for whatever its guest asks (has).
type endings struct {
	mu   sync.Mutex
	want map[uuid.UUID]string // why
	// doing are those the sweep is ending right now.
	doing map[uuid.UUID]string
	wake  chan struct{}
}

func newEndings() *endings {
	return &endings{want: map[uuid.UUID]string{}, wake: make(chan struct{}, 1)}
}

func (e *endings) add(why string, ids []uuid.UUID) {
	e.mu.Lock()
	for _, id := range ids {
		if e.want[id] == "" {
			e.want[id] = why
		}
	}
	e.mu.Unlock()
	select {
	case e.wake <- struct{}{}:
	default: // the sweep is about to look already
	}
}

func (e *endings) take() map[uuid.UUID]string {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.doing, e.want = e.want, map[uuid.UUID]string{}
	return e.doing
}

// has reports whether somebody ended the visit, stored or not yet.
func (e *endings) has(id uuid.UUID) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.want[id] != "" || e.doing[id] != ""
}

// done is told once the endings that take handed out are stored.
func (e *endings) done() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.doing = nil
}

// EndSoon has visits ended without waiting for it. The guest can do nothing
// more from here on. Call it before the guest is told: a page that may sign up
// would answer the notice with that.
func (a *API) EndSoon(why string, ids ...uuid.UUID) { a.ending.add(why, ids) }

// Removed ends the visit of a guest whom a moderator sent away, kicked or
// banned, and has their link ask from now on: they could come back through it
// as somebody else. For everybody else it does nothing.
func (a *API) Removed(id uuid.UUID) {
	if !perm.WasGuest(id) {
		return
	}
	a.EndSoon(wire.GuestRemoved, id)
	if a.Rooms != nil {
		a.Rooms.EndGuest(id, wire.GuestRemoved) // before the moderator's own code closes the connections
	}
}

// AccountEnded is told when an account was banned, disabled or deleted: a
// guest's visit is over, and so are those of a member's guests. They are looked
// for at once, because their maker's rights changed without a change of
// permissions.
func (a *API) AccountEnded(id uuid.UUID) {
	a.Removed(id)
	a.Perms.Changed([]uuid.UUID{id})
}

// Run ends visits until ctx does.
func (a *API) Run(ctx context.Context) {
	tick := time.NewTicker(sweepEvery)
	defer tick.Stop()
	questions := time.NewTicker(a.lookEvery)
	defer questions.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-questions.C:
			a.forgetQuestions(ctx)
			continue
		case <-tick.C:
		case <-a.ending.wake:
		}
		wanted := a.ending.take()
		if err := a.sweep(ctx, wanted); err != nil && ctx.Err() == nil {
			slog.Warn("end visits of guests, tried again later", "err", err)
			a.ending.keep(wanted)
		}
		a.ending.done()
	}
}

// keep puts back what could not be ended. The next tick tries again: waking the
// sweep at once would have it spin while the database is down.
func (e *endings) keep(wanted map[uuid.UUID]string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	for id, why := range wanted {
		if e.want[id] == "" {
			e.want[id] = why
		}
	}
}

// sweep ends the visits that are over: too long, without a sign of the guest
// for too long, without a right to be here, or wanted by somebody. Absence
// counts at the earliest from the start of the server, so an update or a crash
// sends nobody away.
func (a *API) sweep(ctx context.Context, wanted map[uuid.UUID]string) error {
	ended := map[string][]uuid.UUID{}
	err := pgx.BeginFunc(ctx, a.DB, func(tx pgx.Tx) error {
		clear(ended)
		why, err := a.overVisits(ctx, tx, wanted)
		if err != nil || len(why) == 0 {
			return err
		}
		if err := askFromNowOn(ctx, tx, why); err != nil {
			return err
		}
		gone, err := endGuests(ctx, tx, slices.Collect(maps.Keys(why)))
		for _, id := range gone {
			ended[why[id]] = append(ended[why[id]], id)
		}
		return err
	})
	// Also after an error: the answer to the commit may be what got lost.
	for why, ids := range ended {
		a.sendAway(why, ids)
		slog.Info("visits of guests ended", "guests", len(ids), "why", why)
	}
	return err
}

// overVisits finds the running visits that have to end, and why. The visits are
// read before the permissions: a guest who comes in meanwhile is in neither or
// in both.
func (a *API) overVisits(ctx context.Context, tx pgx.Tx, wanted map[uuid.UUID]string) (map[uuid.UUID]string, error) {
	rows, _ := tx.Query(ctx, `
		SELECT g.user_id, g.entered_at <= NOW() - make_interval(secs => $1),
			u.token_version > 0 OR GREATEST(g.last_seen_at, NOW() - make_interval(secs => $2)) <= NOW() - make_interval(secs => $3)
		FROM guests g JOIN users u ON u.id = g.user_id AND u.is_guest WHERE g.ended_at IS NULL`, maxVisit.Seconds(), a.uptime(), maxAbsence.Seconds())
	why := map[uuid.UUID]string{}
	var id uuid.UUID
	var tooLong, absent bool // absent also when their sessions were revoked: they cannot come back
	var running []uuid.UUID
	_, err := pgx.ForEachRow(rows, []any{&id, &tooLong, &absent}, func() error {
		running = append(running, id)
		switch {
		case wanted[id] != "":
			why[id] = wanted[id]
		case tooLong:
			why[id] = wire.GuestTimeOver
		case absent:
			why[id] = wire.GuestOver
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("look at the visits: %w", err)
	}
	if len(running) == 0 {
		return why, nil
	}
	snap, err := a.Perms.SnapshotTx(ctx, tx)
	if err != nil {
		return nil, err
	}
	for _, id := range running {
		if _, _, ok := snap.Guest(id); !ok && why[id] == "" {
			why[id] = wire.GuestOver
		}
	}
	return why, nil
}

// askFromNowOn has the links of removed guests ask about everybody who comes.
// The links are locked before the accounts, as when a link is closed.
func askFromNowOn(ctx context.Context, tx pgx.Tx, why map[uuid.UUID]string) error {
	var removed []uuid.UUID
	for id, w := range why {
		if w == wire.GuestRemoved {
			removed = append(removed, id)
		}
	}
	if len(removed) == 0 {
		return nil
	}
	_, err := tx.Exec(ctx, `
		WITH l AS (SELECT id FROM guest_links WHERE closed_at IS NULL AND NOT ask
			AND id IN (SELECT link_id FROM guests WHERE user_id = ANY($1)) ORDER BY id FOR UPDATE)
		UPDATE guest_links SET ask = TRUE FROM l WHERE guest_links.id = l.id`, removed)
	if err != nil {
		return fmt.Errorf("have links ask: %w", err)
	}
	return nil
}
