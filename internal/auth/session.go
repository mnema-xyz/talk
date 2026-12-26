package auth

import (
	"context"
	"net/http"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
)

type contextKey int

const userKey contextKey = iota

// ErrNoSession is the refusal of a request that carries no valid session.
var ErrNoSession = httpx.ErrUnauthorized("authentication required")

// ErrSessionExpired is the refusal of a request whose session ended by age (the
// token ran out) or by inactivity alone, and nothing else: not signed out, no
// password change, account still active. Same status, code and message as
// ErrNoSession; it only adds the Mnema-Session-State: expired header, so a client
// may keep the unsent text. Every other refusal sends no header.
var ErrSessionExpired = httpx.ErrSessionExpired("authentication required")

// Sessions issues and validates the HttpOnly session cookie. The token never
// touches JavaScript, so an XSS bug cannot exfiltrate it.
type Sessions struct {
	DB     *db.Pool
	Secret string
	// PreviousSecret (JWT_SECRET_PREVIOUS) still verifies sessions and
	// known-device cookies signed before the secret was rotated; nothing is
	// signed with it.
	PreviousSecret string
	// DataKey (DATA_KEY) seals the second factor's data at rest; empty means
	// the keys are derived from Secret. DataKeyPrevious still reads what was
	// sealed before DataKey was rotated (see two_factor_keys.go).
	DataKey         string
	DataKeyPrevious string
	TTL             time.Duration
	Secure          bool

	// touched throttles the activity writes (see touch); its zero value works.
	touched sync.Map
}

// CookieName uses the __Host- prefix on HTTPS, which forces Secure, Path=/ and
// no Domain attribute, so a sibling subdomain cannot overwrite the session.
func (s *Sessions) CookieName() string {
	if s.Secure {
		return "__Host-mnema_session"
	}
	return "mnema_session"
}

// cookieGrace is how long the cookie outlives its token. A session that ends by
// age while someone is typing then still reaches the server once with its
// expired token, which lets the server say "expired" (Mnema-Session-State) so the
// client keeps the unsent text; a browser that dropped the cookie at the token's
// last second would send nothing. The expired token authenticates no route.
const cookieGrace = 24 * time.Hour

// Start issues a session for the user and sets the cookie. The session list
// learns of it with the session's first authenticated request (see touch).
func (s *Sessions) Start(w http.ResponseWriter, u *User, tokenVersion int) error {
	token, err := IssueToken(u.ID, tokenVersion, s.Secret, s.TTL)
	if err != nil {
		return err
	}
	http.SetCookie(w, s.cookie(s.CookieName(), token, int((s.TTL+cookieGrace).Seconds())))
	return nil
}

// Revoke records the request's session id as signed out until its token would
// have expired, and prunes entries that already have. A missing, invalid,
// expired or legacy (no jti) token is ignored.
func (s *Sessions) Revoke(r *http.Request) error {
	c, err := r.Cookie(s.CookieName())
	if err != nil || c.Value == "" {
		return nil
	}
	claims, err := s.parseToken(c.Value)
	if err != nil || claims.ID == "" || claims.ExpiresAt == nil {
		return nil
	}
	ctx := r.Context()
	if _, err := s.DB.Exec(ctx, `DELETE FROM revoked_sessions WHERE expires_at < NOW() - make_interval(days => $1)`, expiredGraceDays); err != nil {
		return err
	}
	// One transaction: the record and the removal of the session stand or fall
	// together, so the sweep never sees a signed-out session that is still listed.
	// The row is removed first, as the sweep does: both take its lock before they
	// write the record, so they cannot wait for each other. A sign-out replaces an
	// idle record the sweep wrote first (EndSessions).
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM user_sessions WHERE jti = $1`, claims.ID); err != nil {
			return err
		}
		return EndSessions(ctx, tx, []string{claims.ID}, []time.Time{claims.ExpiresAt.Time}, false)
	})
}

// End clears the session cookie.
func (s *Sessions) End(w http.ResponseWriter) {
	http.SetCookie(w, s.cookie(s.CookieName(), "", -1))
}

func (s *Sessions) cookie(name, value string, maxAge int) *http.Cookie {
	return &http.Cookie{
		Name:     name,
		Value:    value,
		Path:     "/",
		HttpOnly: true,
		Secure:   s.Secure,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   maxAge,
	}
}

// Authenticate resolves the request's session to the current user. Expired,
// revoked (token_version mismatch) or deleted sessions fail with 401.
func (s *Sessions) Authenticate(r *http.Request) (*User, error) {
	u, _, err := s.AuthenticateRequest(r)
	return u, err
}

// RequireUser rejects unauthenticated requests and stores the user in the context.
func (s *Sessions) RequireUser(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, err := s.Authenticate(r)
		if err != nil {
			if _, ok := httpx.AsAPIError(err); !ok {
				err = httpx.ErrServer(err)
			}
			httpx.WriteError(w, err)
			return
		}
		next.ServeHTTP(w, r.WithContext(WithUser(r.Context(), u)))
	})
}

// UserKey returns the authenticated user's ID as a rate-limit key.
func UserKey(r *http.Request) string {
	if u := UserFrom(r.Context()); u != nil {
		return u.ID.String()
	}
	return ""
}

// WithUser stores the authenticated user in ctx for UserFrom.
func WithUser(ctx context.Context, u *User) context.Context {
	return context.WithValue(ctx, userKey, u)
}

// UserFrom returns the authenticated user, or nil outside RequireUser.
func UserFrom(ctx context.Context) *User {
	u, _ := ctx.Value(userKey).(*User)
	return u
}
