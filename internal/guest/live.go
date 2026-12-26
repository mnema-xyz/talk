package guest

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
)

// What the WebSocket hub asks about guests (ws.GuestDoor).

// AuthenticateRequest returns the guest behind a request to connect.
func (a *API) AuthenticateRequest(r *http.Request) (*auth.User, int, error) {
	v, err := a.visitor(r)
	if err != nil {
		return nil, 0, err
	}
	u := v.User()
	u.IsGuest = true
	return u, v.TokenVersion, nil
}

// SessionClaims names the guest's session and when it ends.
func (a *API) SessionClaims(r *http.Request) (id string, expires time.Time) {
	claims := a.Sessions.GuestClaims(r)
	if claims == nil {
		return "", time.Time{}
	}
	return claims.ID, claims.ExpiresAt.Time
}

// GuestAlive reports whether a connected guest's visit goes on, and notes that
// they are there: whoever is connected is not absent.
func (a *API) GuestAlive(ctx context.Context, id uuid.UUID, tokenVersion int) (bool, error) {
	if _, err := a.visit(ctx, id, tokenVersion); err != nil {
		if errors.Is(err, errNoVisit) {
			err = nil
		}
		return false, err
	}
	_, err := a.DB.Exec(ctx, seenNowSQL, []uuid.UUID{id})
	return err == nil, err
}

const seenNowSQL = `UPDATE guests SET last_seen_at = NOW() WHERE user_id = ANY($1) AND ended_at IS NULL`

// GuestsLeft notes the moment the last connections of guests ended: from here
// their absence counts.
func (a *API) GuestsLeft(ctx context.Context, ids ...uuid.UUID) {
	if _, err := a.DB.Exec(ctx, seenNowSQL, ids); err != nil {
		slog.Warn("note the last sign of guests", "guests", len(ids), "err", err)
	}
}
