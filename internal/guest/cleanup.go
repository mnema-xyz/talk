package guest

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/worker"
)

// What is left of guests, and for how long. A visit (the name, the link, the
// times, the messages) is kept like a member's, unless API.RetentionDays says
// otherwise; the address of the guest goes after API.AddressDays.
const (
	// addressKept is how long the hash of an address outlasts its link.
	addressKept = 24 * time.Hour
	// linkKept is how long a link is kept after nobody could come in any more,
	// and in any case as long as a visit through it.
	linkKept = 30 * 24 * time.Hour
	// openReportKeep is how long after the visit a guest, or their address, is
	// kept at most because a report about them is still open. Else a stranger
	// would only have to wait.
	openReportKeep = 30 * 24 * time.Hour

	cleanUpEvery = time.Minute
	// lookAt is how many visits one run looks at, eraseAtOnce how many of them
	// it erases at most: each erasure reads the whole audit log. The others,
	// who left nothing behind, are deleted together.
	lookAt      = 50
	eraseAtOnce = 5
)

// retryAfter is how long a guest whose erasure failed is left out.
const retryAfter = 10 * time.Minute

var errHeldByReport = errors.New("an open report holds the guest")

// failures are the guests whose erasure failed, until when they are left out.
// The lock is held for a whole run: one clean-up at a time.
type failures struct {
	sync.Mutex
	until map[uuid.UUID]time.Time
}

// Eraser erases a guest like a member who deletes their account (implemented by
// package account). It leaves everybody who is no guest of the past alone and
// says so. before, if given, opens the transaction of the erasure, before the
// account is locked, so that it may lock links; its error, or a guest who is
// not erased, takes back all of it.
type Eraser interface {
	EraseGuest(ctx context.Context, id uuid.UUID, before func(context.Context, pgx.Tx) error) (erased bool, err error)
}

// reportHolds is the condition that an open report keeps the guest g.
func reportHolds(keep string) string {
	return `((g.ended_at IS NULL OR g.ended_at > NOW() - make_interval(secs => ` + keep + `))
		AND EXISTS (SELECT 1 FROM message_reports r WHERE r.reported_user_id = g.user_id AND r.status = 'open'))`
}

// RunCleanUp forgets guests until ctx ends. What is due stands in the database
// alone, so a restart goes on where it was.
func (a *API) RunCleanUp(ctx context.Context) {
	tick := time.NewTicker(cleanUpEvery)
	defer tick.Stop()
	for {
		worker.Tick(worker.JobGuestCleanUp, func() error {
			err := worker.IgnoreDone(ctx, a.CleanUp(ctx, 0))
			if err != nil {
				slog.Warn("forget guests, tried again later", "err", err)
			}
			return err
		})
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

// CleanUp is one run. ahead moves the database's clock for tests.
func (a *API) CleanUp(ctx context.Context, ahead time.Duration) error {
	ctx = db.WithStatementTimeout(ctx, db.BulkStatementTimeout) // the audit log may be long
	a.failed.Lock()
	defer a.failed.Unlock()
	return errors.Join(a.forgetNetTags(ctx, ahead), a.forgetAddresses(ctx, ahead), a.forgetGuests(ctx, ahead), a.forgetLinks(ctx, ahead))
}

// since is a moment before now, as a parameter of make_interval.
func since(d, ahead time.Duration) float64 { return (d - ahead).Seconds() }

func (a *API) forgetNetTags(ctx context.Context, ahead time.Duration) error {
	_, err := a.DB.Exec(ctx, `UPDATE guests SET net_tag = NULL WHERE net_tag IS NOT NULL AND NOT EXISTS (
		SELECT 1 FROM guest_links l WHERE l.id = guests.link_id AND LEAST(l.closed_at, l.expires_at) > NOW() - make_interval(secs => $1))`, since(addressKept, ahead))
	if err != nil {
		return fmt.Errorf("forget address hashes of guests: %w", err)
	}
	return nil
}

// forgetAddresses sets the address of a guest to NULL when its days after the
// visit are over; with no days, at once.
func (a *API) forgetAddresses(ctx context.Context, ahead time.Duration) error {
	_, err := a.DB.Exec(ctx, `UPDATE guests g SET address = NULL WHERE g.address IS NOT NULL
		AND ($1 = 0 OR (g.ended_at <= NOW() - make_interval(secs => $2) AND NOT `+reportHolds("$3")+`))`,
		a.AddressDays, since(days(a.AddressDays), ahead), since(openReportKeep, ahead))
	if err != nil {
		return fmt.Errorf("forget addresses of guests: %w", err)
	}
	return nil
}

func days(n int) time.Duration { return time.Duration(n) * 24 * time.Hour }

func (a *API) forgetLinks(ctx context.Context, ahead time.Duration) error {
	_, err := a.DB.Exec(ctx, `DELETE FROM guest_links l WHERE LEAST(l.closed_at, l.expires_at) <= NOW() - make_interval(secs => $1)
		AND NOT EXISTS (SELECT 1 FROM guests v WHERE v.link_id = l.id)`, since(linkKept, ahead))
	if err != nil {
		return fmt.Errorf("forget guest links: %w", err)
	}
	return nil
}

// forgetGuests deletes the guests of old visits who left nothing behind, and
// erases a few of the others, if the operator set a retention. One that fails is
// left out for a while, so it does not hold up the queue.
func (a *API) forgetGuests(ctx context.Context, ahead time.Duration) error {
	if a.RetentionDays == 0 {
		return nil
	}
	now := time.Now().Add(ahead)
	maps.DeleteFunc(a.failed.until, func(_ uuid.UUID, until time.Time) bool { return !until.After(now) })
	due, err := a.oldVisits(ctx, ahead)
	if err != nil || len(due) == 0 {
		return err
	}
	deleted, traces, err := a.deletePlain(ctx, due)
	if err != nil {
		return err
	}
	erased, failed := 0, []error{}
	for _, id := range due {
		if !traces[id] || erased+len(failed) == eraseAtOnce {
			continue
		}
		ok, err := a.Eraser.EraseGuest(ctx, id, a.unlessReported(id, ahead))
		switch {
		case errors.Is(err, errHeldByReport):
		case err != nil:
			a.failed.until[id] = now.Add(retryAfter)
			failed = append(failed, fmt.Errorf("erase a guest: %w", err))
		case ok:
			erased++
		}
	}
	a.Perms.Invalidate()
	slog.Info("guests forgotten", "deleted", deleted, "erased", erased, "failed", len(failed))
	return errors.Join(failed...)
}

// deletePlain deletes those of due whom nothing names, and says who is named.
// The accounts are locked first: whatever writes about a person holds their
// account too, so it is either seen here or finds them gone.
func (a *API) deletePlain(ctx context.Context, due []uuid.UUID) (deleted int64, traces map[uuid.UUID]bool, err error) {
	err = pgx.BeginFunc(ctx, a.DB, func(tx pgx.Tx) error {
		here, err := ids(tx.Query(ctx, `SELECT id FROM users WHERE id = ANY($1) AND is_guest AND deleted_at IS NULL ORDER BY id FOR UPDATE`, due))
		if err != nil {
			return err
		}
		if traces, err = leftTraces(ctx, tx, here); err != nil {
			return err
		}
		plain := slices.DeleteFunc(here, func(id uuid.UUID) bool { return traces[id] })
		tag, err := tx.Exec(ctx, `DELETE FROM users WHERE id = ANY($1) AND is_guest`, plain)
		deleted = tag.RowsAffected()
		return err
	})
	if err != nil {
		return 0, nil, fmt.Errorf("delete guests: %w", err)
	}
	return deleted, traces, nil
}

// unlessReported keeps a guest about whom a report came since they were found.
func (a *API) unlessReported(id uuid.UUID, ahead time.Duration) func(context.Context, pgx.Tx) error {
	return func(ctx context.Context, tx pgx.Tx) error {
		// Locked in a statement of its own: the next one sees a report that
		// was filed while this one waited.
		if _, err := tx.Exec(ctx, `SELECT 1 FROM users WHERE id = $1 AND is_guest FOR UPDATE`, id); err != nil {
			return fmt.Errorf("lock a guest: %w", err)
		}
		var held bool
		err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM guests g WHERE g.user_id = $1 AND `+reportHolds("$2")+`)`,
			id, since(openReportKeep, ahead)).Scan(&held)
		if err != nil {
			return fmt.Errorf("look for a report about a guest: %w", err)
		}
		if held {
			return errHeldByReport
		}
		return nil
	}
}

// oldVisits finds whose visit is over long enough, the oldest first. A member
// who was a guest once has no visit and is never among them.
func (a *API) oldVisits(ctx context.Context, ahead time.Duration) ([]uuid.UUID, error) {
	failed := slices.AppendSeq([]uuid.UUID{}, maps.Keys(a.failed.until)) // never nil: NULL would leave out everybody
	return ids(a.DB.Query(ctx, `
		SELECT g.user_id FROM guests g JOIN users u ON u.id = g.user_id AND u.is_guest
		WHERE g.ended_at <= NOW() - make_interval(secs => $1) AND NOT g.user_id = ANY($2)
			AND NOT `+reportHolds("$3")+`
		ORDER BY g.ended_at, g.user_id LIMIT $4`,
		since(days(a.RetentionDays), ahead), failed, since(openReportKeep, ahead), lookAt))
}

// leftTraces says which of the guests something else still names: a message, a
// report, a note of the moderators or the audit log. A timeout, a ban or a
// disabled account count too: their entry in the log is written afterwards. The two texts that can
// hold an id anywhere are read once for all: a guest's id is known by its end.
func leftTraces(ctx context.Context, q db.Querier, who []uuid.UUID) (map[uuid.UUID]bool, error) {
	named, err := ids(q.Query(ctx, `
		SELECT user_id FROM messages WHERE user_id = ANY($1)
		UNION SELECT id FROM users WHERE id = ANY($1) AND is_guest AND (timeout_until IS NOT NULL OR banned_at IS NOT NULL OR disabled_at IS NOT NULL)
		UNION SELECT reported_user_id FROM message_reports WHERE reported_user_id = ANY($1)
		UNION SELECT subject_id FROM moderation_notes WHERE subject_id = ANY($1)
		UNION SELECT actor_id FROM audit_log WHERE actor_id = ANY($1)
		UNION SELECT target_id::uuid FROM audit_log WHERE target_type = 'user' AND target_id = ANY($1::uuid[]::text[])
		UNION SELECT m[1]::uuid FROM (
				SELECT details::text AS t FROM audit_log WHERE details::text LIKE '%-ffffffffffff%'
				UNION ALL SELECT snapshot::text FROM message_reports WHERE snapshot::text LIKE '%-ffffffffffff%') x,
			regexp_matches(x.t, '([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-ffffffffffff)', 'g') m
		WHERE m[1]::uuid = ANY($1)`, who))
	if err != nil {
		return nil, err
	}
	out := make(map[uuid.UUID]bool, len(named))
	for _, id := range named {
		out[id] = true
	}
	return out, nil
}
