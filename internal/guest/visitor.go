package guest

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// Visitor is the guest behind a request, checked against the database and the
// permissions as they are now.
type Visitor struct {
	ID             uuid.UUID
	Username, Name string
	Visit          perm.GuestVisit
	Rights         perm.Set
	// SessionID, TokenVersion and SessionEnds are those of the cookie.
	SessionID    string
	TokenVersion int
	SessionEnds  time.Time
	// Ends is when the visit is over at the latest.
	Ends time.Time
	// Asked: they would like to become a member; Allowed: somebody lets them.
	Asked, Allowed bool
}

// User is the visitor as the code shared with members wants the author of one
// change. It must not become the user of the request (auth.UserFrom): a handler
// of the members' would take it for one of them.
func (v *Visitor) User() *auth.User {
	return &auth.User{ID: v.ID, Username: v.Username, DisplayName: v.Name, Role: "user"}
}

type visitorKey struct{}

// From returns the guest of a request inside the guests' door.
func From(ctx context.Context) *Visitor {
	v, _ := ctx.Value(visitorKey{}).(*Visitor)
	return v
}

func visitorID(r *http.Request) string { return From(r.Context()).ID.String() }

// errNoVisit is the one answer to everybody who is not a guest right now,
// whatever the reason.
var errNoVisit = httpx.ErrUnauthorized("no visit: come in through a link first")

// requireGuest admits guests whose visit is running and whose link still
// counts. A member's token is as well signed as a guest's, so the account
// decides, not the cookie it came in.
func (a *API) requireGuest(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		v, err := a.visitor(r)
		if err != nil {
			httpx.WriteError(w, err)
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), visitorKey{}, v)))
	})
}

// visitor is the guest whose cookie the request carries.
func (a *API) visitor(r *http.Request) (*Visitor, error) {
	claims := a.Sessions.GuestClaims(r)
	if claims == nil {
		return nil, errNoVisit
	}
	v, err := a.visit(r.Context(), claims.UserID, claims.TokenVersion)
	if err != nil {
		if _, ok := httpx.AsAPIError(err); !ok {
			err = httpx.ErrServer(err)
		}
		return nil, err
	}
	v.SessionID, v.SessionEnds = claims.ID, claims.ExpiresAt.Time
	return v, nil
}

// visit reads a running visit, and notes once a minute that there was a sign
// of the guest.
func (a *API) visit(ctx context.Context, id uuid.UUID, tokenVersion int) (*Visitor, error) {
	v := &Visitor{ID: id, TokenVersion: tokenVersion}
	var stale bool
	var giver *uuid.UUID
	err := a.DB.QueryRow(ctx, `
		SELECT u.username, u.display_name, g.entered_at + make_interval(hours => $2), g.last_seen_at < NOW() - INTERVAL '1 minute',
			g.signup_asked_at IS NOT NULL, b.id
		FROM guests g JOIN users u ON u.id = g.user_id AND u.is_guest
		LEFT JOIN users b ON b.id = g.signup_by AND NOT `+auth.InactiveSQL("b")+`
		WHERE g.user_id = $1 AND g.ended_at IS NULL AND g.entered_at > NOW() - make_interval(hours => $2)
			AND u.token_version = $3 AND NOT `+auth.InactiveSQL("u"), id, int(maxVisit/time.Hour), tokenVersion).
		Scan(&v.Username, &v.Name, &v.Ends, &stale, &v.Asked, &giver)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && a.ending.has(id) {
		return nil, errNoVisit
	}
	if err != nil {
		return nil, fmt.Errorf("look up a visit: %w", err)
	}
	snap, err := a.Perms.Snapshot(ctx)
	if err != nil {
		return nil, err
	}
	var ok bool
	if v.Visit, v.Rights, ok = snap.Guest(id); !ok {
		return nil, errNoVisit
	}
	v.Allowed = giver != nil && mayTakeIn(snap, perm.Subject{ID: *giver}, v.Visit.Link) == nil
	if stale {
		if _, err := a.DB.Exec(ctx, `UPDATE guests SET last_seen_at = NOW() WHERE user_id = $1`, id); err != nil {
			return nil, fmt.Errorf("note a visit: %w", err)
		}
	}
	return v, nil
}

// StillHere is asked in the transaction of everything a guest changes: it
// refuses one whose visit ended since the request came in, and holds back an
// ending until the change is stored: endGuests takes the account first.
func StillHere(ctx context.Context, tx pgx.Tx, id uuid.UUID) error {
	if err := lockRow(ctx, tx, errNoVisit, `SELECT 1 FROM users WHERE id = $1 AND is_guest FOR KEY SHARE`, id); err != nil {
		return err
	}
	return lockRow(ctx, tx, errNoVisit, `SELECT 1 FROM guests WHERE user_id = $1 AND ended_at IS NULL`, id)
}

// RelayAlive reports whether a credential of the built-in relay may go on: the
// visit is running, with the token version the credential was handed out for.
func (a *API) RelayAlive(ctx context.Context, id uuid.UUID, tokenVersion int) (bool, error) {
	var alive bool
	err := a.DB.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM guests g JOIN users u ON u.id = g.user_id AND u.is_guest
		WHERE g.user_id = $1 AND g.ended_at IS NULL AND u.token_version = $2 AND NOT `+auth.InactiveSQL("u")+`)`, id, tokenVersion).Scan(&alive)
	return alive, err
}
