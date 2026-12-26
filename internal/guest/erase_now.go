package guest

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/audit"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

var (
	errGuestReported = httpx.ErrConflict("a report about this guest is open: close it first")
	errGuestIsMember = httpx.ErrConflict("this guest is a member now: only they can delete their account")
)

// Visit is one visit as the administrators see it.
type Visit struct {
	ID   uuid.UUID `json:"id" format:"uuid"`
	Name string    `json:"name"`
	// ChannelID and PostID are where the link led; omitted once the link is gone.
	ChannelID *uuid.UUID `json:"channel_id,omitempty" binding:"optional" format:"uuid"`
	PostID    *uuid.UUID `json:"post_id,omitempty" binding:"optional" format:"uuid"`
	At        time.Time  `json:"at" format:"date-time"`
	// EndedAt is omitted while the guest is inside.
	EndedAt *time.Time `json:"ended_at,omitempty" binding:"optional" format:"date-time"`
	// Address is the network address the guest came from. Only the Owner is told
	// it, and only while it is kept.
	Address *string `json:"address,omitempty" binding:"optional"`
}

// maxVisits is how many visits the administrators are shown.
const maxVisits = 1000

// listVisits lists everybody who is not forgotten yet, the newest first: also who
// was in a Talk and wrote nothing, or nobody could find them to delete them.
// addresses: the reader is the Owner.
func (a *API) listVisits(ctx context.Context, addresses bool) ([]Visit, error) {
	rows, _ := a.DB.Query(ctx, `SELECT g.user_id, u.display_name, l.channel_id, l.post_id, g.entered_at, g.ended_at,
			CASE WHEN $2 THEN host(g.address) END
		FROM guests g JOIN users u ON u.id = g.user_id AND u.is_guest LEFT JOIN guest_links l ON l.id = g.link_id
		ORDER BY g.entered_at DESC, g.user_id LIMIT $1`, maxVisits, addresses)
	out, err := pgx.CollectRows(rows, pgx.RowToStructByPos[Visit])
	if err != nil {
		return nil, fmt.Errorf("list visits of guests: %w", err)
	}
	return out, nil
}

// eraseGuestNow handles DELETE /api/admin/guests/{userID}.
//
// @Summary Delete a guest now
// @Description Owner and Administrators only. Erases one guest: their name, address, the link, the times and the text of their messages go, and what the audit log says about them; answers of members stay. A guest who is still inside is sent away first, and their link asks about everybody from then on. Refused with 409 while a report about them is open (at most 30 days after the visit), and for somebody who became a member: that is the deletion of an account, which only they can do. Recorded in the audit log as guest.erase, without the name. 404 while guest links are not available.
// @ID eraseGuest
// @Tags Guests
// @Produce json
// @Security cookieAuth
// @Param userID path string true "The guest." Format(uuid)
// @Success 204 "Success, no content."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): bad IDs."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: only the Owner and members with the Administrator permission may do it, or cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: no such guest, or they are deleted already."
// @Failure 409 {object} httpx.ErrorResponse "CONFLICT: a report about the guest is open, or the guest is a member now. Nothing was deleted."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 503 {object} httpx.ErrorResponse "UNAVAILABLE: the server is busy; try again."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/admin/guests/{userID} [delete]
func (a *API) eraseGuestNow(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.PathUUID(r, "userID")
	if err != nil {
		return err
	}
	if err := a.eraseNow(r.Context(), id); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// eraseNow erases one guest without waiting for the clean-up. Sending them
// away and the erasure are one transaction: everything or nothing.
func (a *API) eraseNow(ctx context.Context, id uuid.UUID) error {
	if err := a.mayErase(ctx, a.DB, id); err != nil {
		return err
	}
	var ended []uuid.UUID
	erased, err := a.Eraser.EraseGuest(ctx, id, func(ctx context.Context, tx pgx.Tx) (err error) {
		if ended, err = sendOut(ctx, tx, id); err != nil {
			return err
		}
		// Asked under the lock of the account: a report or a sign-up waits for it.
		if err := a.mayErase(ctx, tx, id); err != nil {
			return err
		}
		// Before the erasure, which takes name and details out of it.
		return a.Audit.RecordTx(ctx, tx, audit.Entry{Action: "guest.erase", TargetType: "user", TargetID: id.String()})
	})
	if len(ended) > 0 && (erased || a.visitOver(ctx, id)) {
		a.sendAway(wire.GuestRemoved, ended)
	}
	if err != nil {
		return err
	}
	if !erased { // deleted, or a member, since it was looked up
		if err := a.mayErase(ctx, a.DB, id); err != nil {
			return err
		}
		return errGuestNotFound
	}
	a.Perms.Invalidate()
	return nil
}

// sendOut ends the visit of a guest like a moderator does, and has their link
// ask only if it did. The link is locked before the account, the documented order.
func sendOut(ctx context.Context, tx pgx.Tx, id uuid.UUID) ([]uuid.UUID, error) {
	if _, err := tx.Exec(ctx, `SELECT 1 FROM guest_links WHERE id IN (SELECT link_id FROM guests WHERE user_id = $1) FOR UPDATE`, id); err != nil {
		return nil, fmt.Errorf("lock a guest's link: %w", err)
	}
	ended, err := endGuests(ctx, tx, []uuid.UUID{id})
	if err != nil || len(ended) == 0 {
		return nil, err
	}
	return ended, askFromNowOn(ctx, tx, map[uuid.UUID]string{id: wire.GuestRemoved})
}

// visitOver is for an erasure that failed: the answer to the commit may be what
// got lost. In doubt the visit is over.
func (a *API) visitOver(ctx context.Context, id uuid.UUID) bool {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	var inside bool
	err := a.DB.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM guests WHERE user_id = $1 AND ended_at IS NULL)`, id).Scan(&inside)
	return err != nil || !inside
}

// mayErase says why a guest cannot be erased.
func (a *API) mayErase(ctx context.Context, q db.Querier, id uuid.UUID) error {
	var guest, reported bool
	err := q.QueryRow(ctx, `SELECT u.is_guest, COALESCE(`+reportHolds("$2")+`, FALSE)
		FROM users u LEFT JOIN guests g ON g.user_id = u.id WHERE u.id = $1 AND u.deleted_at IS NULL`, id, openReportKeep.Seconds()).
		Scan(&guest, &reported)
	switch {
	case errors.Is(err, pgx.ErrNoRows), err == nil && !guest && !perm.WasGuest(id):
		return errGuestNotFound
	case err != nil:
		return fmt.Errorf("look up a guest to erase: %w", err)
	case !guest:
		return errGuestIsMember
	case reported:
		return errGuestReported
	}
	return nil
}
