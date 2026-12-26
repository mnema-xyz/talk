package guest

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

var errGuestNotFound = httpx.ErrNotFound("guest not found")

// removeGuest handles DELETE /api/guests/{userID}.
//
// @Summary Send a guest away
// @Description Ends the visit of a guest at once and has their link ask about everybody who comes from now on. For the member who made the link, for holders of Kick members who see the channel, and in a Talk for holders of Disconnect members there; for everybody else, and once the visit is over, the guest does not exist (404). Recorded in the audit log as guest.remove. 404 while guest links are not available.
// @ID removeGuest
// @Tags Guests
// @Produce json
// @Security cookieAuth
// @Param userID path string true "The guest." Format(uuid)
// @Success 204 "Success, no content."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, bad IDs or failed validation."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: no such guest is here, or they are not the member's to send away."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guests/{userID} [delete]
func (a *API) removeGuest(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.PathUUID(r, "userID")
	if err != nil {
		return err
	}
	if err := a.remove(r.Context(), auth.UserFrom(r.Context()).Subject(), id); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// remove sends a guest away on sub's word.
func (a *API) remove(ctx context.Context, sub perm.Subject, id uuid.UUID) error {
	var ended []uuid.UUID
	err := pgx.BeginFunc(ctx, a.DB, func(tx pgx.Tx) error {
		if err := lockActor(ctx, tx, sub, errGuestNotFound); err != nil {
			return err
		}
		l, err := lockLinkOf(ctx, tx, id)
		if err != nil {
			return err
		}
		snap, err := a.Perms.SnapshotTx(ctx, tx)
		if err != nil {
			return err
		}
		if !mayRemove(snap, sub, l) {
			return errGuestNotFound
		}
		if err := askFromNowOn(ctx, tx, map[uuid.UUID]string{id: wire.GuestRemoved}); err != nil {
			return err
		}
		if ended, err = endGuests(ctx, tx, []uuid.UUID{id}); err != nil {
			return err
		}
		if len(ended) == 0 {
			return errGuestNotFound // over since the link was read
		}
		return a.record(ctx, tx, "guest.remove", l, map[string]any{"guest_id": id.String()})
	})
	// Also after an error: the answer to the commit may be what got lost.
	a.sendAway(wire.GuestRemoved, ended)
	return err
}

// lockLinkOf locks the link of a running visit.
func lockLinkOf(ctx context.Context, tx pgx.Tx, guest uuid.UUID) (*Link, error) {
	var link *uuid.UUID
	err := tx.QueryRow(ctx, `SELECT link_id FROM guests WHERE user_id = $1 AND ended_at IS NULL`, guest).Scan(&link)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, fmt.Errorf("find a guest's link: %w", err)
	}
	if link == nil {
		return nil, errGuestNotFound
	}
	l, _, err := lockLink(ctx, tx, *link)
	if errors.Is(err, errLinkNotFound) {
		err = errGuestNotFound
	}
	return l, err
}

func mayRemove(snap *perm.Snapshot, sub perm.Subject, l *Link) bool {
	if l.CreatedBy == sub.ID {
		return true
	}
	p := snap.Channel(sub, l.ChannelID)
	return p.Has(perm.ViewChannel) && (snap.Global(sub).Has(perm.KickMembers) || l.Scope == perm.GuestTalk && p.Has(perm.DisconnectMembers))
}
