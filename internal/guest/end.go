package guest

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/safego"
)

var errLinkNotFound = httpx.ErrNotFound("guest link not found")

// closeLink closes a link for good and ends the visits of its guests with it.
// The maker may always do that, also after losing the right to share, and so
// may holders of Manage invites who see the channel; for everybody else the
// link does not exist. Closing a closed link changes nothing.
func (a *API) closeLink(ctx context.Context, sub perm.Subject, id uuid.UUID) error {
	var ended []uuid.UUID
	err := pgx.BeginFunc(ctx, a.DB, func(tx pgx.Tx) error {
		if err := lockActor(ctx, tx, sub, errLinkNotFound); err != nil {
			return err
		}
		l, closed, err := lockLink(ctx, tx, id)
		if err != nil {
			return err
		}
		if l.CreatedBy != sub.ID {
			if err := a.mayCloseOthers(ctx, tx, sub, l.ChannelID); err != nil {
				return err
			}
		}
		if closed {
			return nil
		}
		if _, err := tx.Exec(ctx, `UPDATE guest_links SET closed_at = NOW() WHERE id = $1`, id); err != nil {
			return fmt.Errorf("close guest link: %w", err)
		}
		if ended, err = endGuestsOf(ctx, tx, id); err != nil {
			return err
		}
		return a.record(ctx, tx, "guest.link_close", l, map[string]any{"guests_ended": len(ended)})
	})
	// Also after an error: the answer to the commit may be what got lost.
	a.sendAway(wire.GuestLinkClosed, ended)
	return err
}

// endVisit ends the visit of one guest who leaves.
func (a *API) endVisit(ctx context.Context, id uuid.UUID) error {
	var ended []uuid.UUID
	err := pgx.BeginFunc(ctx, a.DB, func(tx pgx.Tx) (err error) {
		ended, err = endGuests(ctx, tx, []uuid.UUID{id})
		return err
	})
	a.sendAway(wire.GuestLeft, ended)
	return err
}

// lockActor holds the account of the member who acts, which the audit entry at
// the end needs. It comes before the link, as in the deletion of that account,
// which then takes the member's links: the other order is a deadlock.
func lockActor(ctx context.Context, tx pgx.Tx, sub perm.Subject, gone error) error {
	return lockRow(ctx, tx, gone, `SELECT 1 FROM users WHERE id = $1 AND NOT is_guest FOR KEY SHARE`, sub.ID)
}

// lockLink reads a link and holds it, so that nobody comes in through it
// until the transaction ends.
func lockLink(ctx context.Context, tx pgx.Tx, id uuid.UUID) (l *Link, closed bool, err error) {
	l = &Link{ID: id}
	err = tx.QueryRow(ctx, `SELECT scope, channel_id, post_id, created_by, closed_at IS NOT NULL FROM guest_links WHERE id = $1 FOR UPDATE`, id).
		Scan(&l.Scope, &l.ChannelID, &l.PostID, &l.CreatedBy, &closed)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, errLinkNotFound
	}
	if err != nil {
		return nil, false, fmt.Errorf("lock guest link: %w", err)
	}
	return l, closed, nil
}

func (a *API) mayCloseOthers(ctx context.Context, tx pgx.Tx, sub perm.Subject, ch uuid.UUID) error {
	snap, err := a.Perms.SnapshotTx(ctx, tx)
	if err != nil {
		return err
	}
	if !managesInvites(snap, sub) || !snap.Channel(sub, ch).Has(perm.ViewChannel) {
		return errLinkNotFound
	}
	return nil
}

// endGuestsOf ends the running visits of a link the caller holds.
func endGuestsOf(ctx context.Context, tx pgx.Tx, link uuid.UUID) ([]uuid.UUID, error) {
	inside, err := ids(tx.Query(ctx, `SELECT user_id FROM guests WHERE link_id = $1 AND ended_at IS NULL`, link))
	if err != nil || len(inside) == 0 {
		return nil, err
	}
	return endGuests(ctx, tx, inside)
}

// endGuests is the one way a visit ends: the time, no permission to become a
// member any more, and a new token version, which is all an open connection
// knows. It returns whose visit it ended; whoever became a member or was ended
// meanwhile is not among them. The accounts are locked before the visits, as
// the erasure does, and in one order, so two endings never wait for each
// other; whatever a guest changes holds their account too (StillHere) and is
// stored before the end or refused. After the commit the caller calls sendAway.
func endGuests(ctx context.Context, tx pgx.Tx, who []uuid.UUID) ([]uuid.UUID, error) {
	guests, err := ids(tx.Query(ctx, `SELECT id FROM users WHERE id = ANY($1) AND is_guest ORDER BY id FOR UPDATE`, who))
	if err != nil {
		return nil, err
	}
	running, err := ids(tx.Query(ctx, `UPDATE guests SET ended_at = clock_timestamp(), signup_by = NULL
		WHERE user_id = ANY($1) AND ended_at IS NULL RETURNING user_id`, guests))
	if err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, `UPDATE users SET token_version = token_version + 1 WHERE id = ANY($1) AND is_guest`, running); err != nil {
		return nil, fmt.Errorf("end the sessions of guests: %w", err)
	}
	return running, nil
}

func ids(rows pgx.Rows, err error) ([]uuid.UUID, error) {
	if err != nil {
		return nil, fmt.Errorf("find guests: %w", err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, fmt.Errorf("find guests: %w", err)
	}
	return out, nil
}

// noticeTime is how long the connections of an ended guest stay open, so that
// they still hear why.
const noticeTime = 250 * time.Millisecond

// sendAway makes the end of visits felt at once: the guests are out of the
// Talk and are sent nothing but why, the rights are read again, and a moment
// later the connections close.
func (a *API) sendAway(why string, ended []uuid.UUID) {
	if len(ended) == 0 {
		return
	}
	if a.Rooms != nil {
		for _, id := range ended {
			a.Rooms.EndGuest(id, why)
		}
	}
	a.Perms.Changed(ended)
	if a.Live == nil {
		return
	}
	safego.AfterFunc("guest_disconnect", noticeTime, safego.Crash, func() {
		for _, id := range ended {
			a.Live.DisconnectUser(id)
		}
	})
}
