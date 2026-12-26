package auth

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// AuthenticateRequest is Authenticate plus the token version of the verified
// session cookie. It equals the user's token_version at the time of the check;
// long-lived connections (WebSockets) keep it to notice later revocations
// (password change, "log out everywhere", disabled account).
func (s *Sessions) AuthenticateRequest(r *http.Request) (*User, int, error) {
	c, err := r.Cookie(s.CookieName())
	if err != nil || c.Value == "" {
		return nil, 0, ErrNoSession
	}
	claims, err := s.parseToken(c.Value)
	if err != nil {
		if old, ok := s.expiredClaims(c.Value); ok {
			return nil, 0, s.refusal(r.Context(), old, true)
		}
		return nil, 0, ErrNoSession
	}
	u, tv, err := sessionUser(r.Context(), s.DB, claims.UserID, claims.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, 0, s.refusal(r.Context(), claims, false)
	}
	if err != nil {
		return nil, 0, err
	}
	if tv != claims.TokenVersion {
		return nil, 0, ErrNoSession
	}
	s.touch(r, claims)
	return u, claims.TokenVersion, nil
}

// SessionClaims returns the session id and expiry of the request's verified
// cookie, for long-lived connections that must end with the session: when it
// is signed out (its id lands in revoked_sessions) or when the token expires.
// A request without a valid cookie yields an empty id and a zero time. Tokens
// issued before session ids existed have an empty id.
func (s *Sessions) SessionClaims(r *http.Request) (string, time.Time) {
	c, err := r.Cookie(s.CookieName())
	if err != nil || c.Value == "" {
		return "", time.Time{}
	}
	claims, err := s.parseToken(c.Value)
	if err != nil || claims.ExpiresAt == nil {
		return "", time.Time{}
	}
	return claims.ID, claims.ExpiresAt.Time
}

// SessionBinding is SessionClaims plus the token version the cookie was
// issued with, for credentials handed to another service that must stop
// working with this session (TURN): signed out, a newer token version or
// expired. ok is false without a valid cookie.
func (s *Sessions) SessionBinding(r *http.Request) (id string, tokenVersion int, expires time.Time, ok bool) {
	c, err := r.Cookie(s.CookieName())
	if err != nil || c.Value == "" {
		return "", 0, time.Time{}, false
	}
	claims, err := s.parseToken(c.Value)
	if err != nil || claims.ExpiresAt == nil {
		return "", 0, time.Time{}, false
	}
	return claims.ID, claims.TokenVersion, claims.ExpiresAt.Time, true
}

// SessionAlive reports whether the session jti of the user, issued with token
// version tv, is still signed in: the account is active, its token version is
// still tv and the session was not signed out. An unknown user is not alive.
func (s *Sessions) SessionAlive(ctx context.Context, userID uuid.UUID, jti string, tv int) (bool, error) {
	_, current, err := sessionUser(ctx, s.DB, userID, jti)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return current == tv, nil
}

// refusal is the 401 for a session that no longer works: ErrSessionExpired when
// it ended by age or inactivity alone (a token past its expiry, or a session idle
// for longer than the community's limit) and the account and the session are
// otherwise as they were, ErrNoSession (no header) for everything else, including
// a lookup that fails.
// expiredGraceDays is how long past its expiry a token still counts as one that merely ran out, and
// how long its sign-out record is kept after that: without the record a signed-out session could not
// be told from one that expired, so a token older than this is never reported as expired.
const expiredGraceDays = 30

func (s *Sessions) refusal(ctx context.Context, claims *Claims, tokenExpired bool) error {
	if tokenExpired && (claims.ID == "" || claims.ExpiresAt == nil || time.Since(claims.ExpiresAt.Time) > expiredGraceDays*24*time.Hour) {
		return ErrNoSession
	}
	var ended bool
	err := s.DB.QueryRow(ctx, `SELECT EXISTS (
			SELECT 1 FROM users WHERE id = $1 AND `+ActiveSQL("")+` AND NOT is_bot AND NOT is_guest AND token_version = $3)
		AND NOT EXISTS (SELECT 1 FROM revoked_sessions WHERE jti = $2 AND NOT idle)
		AND ($4 OR EXISTS (SELECT 1 FROM user_sessions WHERE jti = $2 AND `+InactiveSessionSQL+`)
			OR EXISTS (SELECT 1 FROM revoked_sessions WHERE jti = $2 AND idle))`,
		claims.UserID, claims.ID, claims.TokenVersion, tokenExpired).Scan(&ended)
	if err != nil || !ended {
		return ErrNoSession
	}
	return ErrSessionExpired
}
