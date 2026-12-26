package guest

import (
	"context"
	"fmt"
	"net/http"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/audit"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/raid"
)

// PauseRequest is the body of PUT /api/admin/raid/guests.
type PauseRequest struct {
	Active bool `json:"active"`
	// RemoveGuests also closes every guest link for good and sends all guests
	// away; only together with active.
	RemoveGuests bool `json:"remove_guests" binding:"optional"`
	// Hours is how long the pause lasts; required with active.
	Hours int `json:"hours" binding:"optional" minimum:"1" maximum:"24"`
}

func (req PauseRequest) validate() error {
	if !req.Active && req.RemoveGuests {
		return httpx.ErrInvalidInput("guests can only be sent away together with a pause")
	}
	if req.Active && (req.Hours < 1 || req.Hours > raid.MaxGuestPauseHours) {
		return httpx.ErrInvalidInput(fmt.Sprintf("hours must be between 1 and %d", raid.MaxGuestPauseHours))
	}
	return nil
}

// putPause handles PUT /api/admin/raid/guests.
//
// @Summary Pause guest links, or send all guests away
// @Description Owner and Administrators only; audited. While guests are paused no link lets anybody in and none can be made; who is inside stays. `hours` (1 to 24) is required and ends the pause by itself; `active: false` ends it at once. With `remove_guests` every guest link is also closed for good and every guest sent away, or they would be back after the pause. It never starts by itself. A lockdown shuts the door for guests as well. Tells other administrators with `guest_pause`; the state is in GET /api/admin/guests and outlasts a restart. When sending the guests away fails (500), the pause is on all the same. 404 while guest links are not available.
// @ID setGuestPause
// @Tags Guests
// @Accept json
// @Produce json
// @Security cookieAuth
// @Param request body PauseRequest true "The pause."
// @Success 200 {object} raid.GuestPause "The pause now in force."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields or failed validation."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: only the Owner and members with the Administrator permission may change it, or cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: guest links are not available."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/admin/raid/guests [put]
func (a *API) putPause(w http.ResponseWriter, r *http.Request) error {
	var req PauseRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	if err := req.validate(); err != nil {
		return err
	}
	p, err := a.pause(r.Context(), auth.UserFrom(r.Context()).Subject(), req)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, p)
	return nil
}

// pause shuts the door first, in a step of its own. From then on nobody comes in
// and no link is made, so what is closed after that is everything, and closing
// needs no lock of the settings: a channel that is being deleted holds its
// links and wants the settings.
func (a *API) pause(ctx context.Context, sub perm.Subject, req PauseRequest) (raid.GuestPause, error) {
	hours := req.Hours
	if !req.Active {
		hours = 0
	}
	p, err := raid.SetGuestPause(ctx, a.DB, hours)
	if err != nil {
		return p, err
	}
	if a.Events != nil {
		a.Events.BroadcastPerm(perm.Administrator, wire.GuestPause{Active: p.Active, Until: p.Until})
	}
	if req.RemoveGuests {
		err = a.allOut(ctx, sub)
	}
	return p, err
}

// allOut closes every link for good and ends every visit.
func (a *API) allOut(ctx context.Context, sub perm.Subject) error {
	var ended []uuid.UUID
	err := pgx.BeginFunc(ctx, a.DB, func(tx pgx.Tx) error {
		links, err := lockAllLinks(ctx, tx, sub)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE guest_links SET closed_at = NOW() WHERE id = ANY($1) AND closed_at IS NULL`, links); err != nil {
			return fmt.Errorf("close all guest links: %w", err)
		}
		inside, err := ids(tx.Query(ctx, `SELECT user_id FROM guests WHERE ended_at IS NULL`))
		if err != nil {
			return err
		}
		if ended, err = endGuests(ctx, tx, inside); err != nil {
			return err
		}
		return a.Audit.RecordTx(ctx, tx, audit.Entry{Action: "guest.all_out", TargetType: "settings",
			Details: map[string]any{"links_closed": len(links), "guests_ended": len(ended)}})
	})
	// Also after an error: the answer to the commit may be what got lost.
	a.sendAway(wire.GuestLinkClosed, ended)
	return err
}

// lockAllLinks locks the open links and before them, in the order of lockPlace,
// everything whose deletion takes links along: the makers, the channels and the
// posts. Else it and such a deletion could each hold a link the other wants.
func lockAllLinks(ctx context.Context, tx pgx.Tx, sub perm.Subject) ([]uuid.UUID, error) {
	const open = `FROM guest_links WHERE closed_at IS NULL`
	for _, sql := range []string{
		`SELECT id FROM users WHERE NOT is_guest AND (id = $1 OR id IN (SELECT created_by ` + open + `)) ORDER BY id FOR KEY SHARE`,
		`SELECT id FROM channels WHERE $1::uuid IS NOT NULL AND id IN (SELECT channel_id ` + open + `) ORDER BY id FOR KEY SHARE`,
		`SELECT id FROM messages WHERE $1::uuid IS NOT NULL AND id IN (SELECT post_id ` + open + `) ORDER BY id FOR KEY SHARE`,
	} {
		if _, err := ids(tx.Query(ctx, sql, sub.ID)); err != nil {
			return nil, err
		}
	}
	return ids(tx.Query(ctx, `SELECT id `+open+` ORDER BY id FOR UPDATE`))
}
