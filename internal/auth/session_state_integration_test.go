//go:build integration

package auth

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// Mnema-Session-State: expired only for a session that ended by age or inactivity alone;
// every other way a session ends answers the plain 401 without a header.
func TestSessionStateSaysExpiredOnlyForAgeAndInactivity(t *testing.T) {
	p, admin, member := authFixture(t)
	ctx := context.Background()
	s := &Sessions{DB: p, Secret: strings.Repeat("k", 32), TTL: time.Hour}
	issue := func(id uuid.UUID, ttl time.Duration) string {
		token, err := IssueToken(id, 0, s.Secret, ttl)
		if err != nil {
			t.Fatal(err)
		}
		return token
	}
	refused := func(token string) error {
		_, _, err := s.AuthenticateRequest(requestWithToken(s, token))
		return err
	}
	// last_active_at far in the past: idle for longer than the community's limit.
	idle := func(token string) {
		if _, err := s.Authenticate(requestWithToken(s, token)); err != nil {
			t.Fatalf("fresh session: %v", err)
		}
		if _, err := p.Exec(ctx, `UPDATE user_sessions SET last_active_at = NOW() - INTERVAL '400 days'`); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("a token past its expiry", func(t *testing.T) {
		if err := refused(issue(member.ID, -time.Minute)); err != ErrSessionExpired {
			t.Fatalf("got %v, want expired", err)
		}
	})
	t.Run("a token expired for longer than the grace period is not reported as expired", func(t *testing.T) {
		if err := refused(issue(member.ID, -(expiredGraceDays*24+1)*time.Hour)); err != ErrNoSession {
			t.Fatalf("got %v, want the plain refusal", err)
		}
	})
	t.Run("a forged token past its expiry is not believed", func(t *testing.T) {
		other := &Sessions{DB: p, Secret: strings.Repeat("x", 32), TTL: time.Hour}
		token, _ := IssueToken(member.ID, 0, other.Secret, -time.Minute)
		if err := refused(token); err != ErrNoSession {
			t.Fatalf("got %v, want the plain refusal", err)
		}
	})
	t.Run("an idle session, before and after the sweep", func(t *testing.T) {
		token := issue(member.ID, time.Hour)
		idle(token)
		if err := refused(token); err != ErrSessionExpired {
			t.Fatalf("before the sweep: got %v, want expired", err)
		}
		if _, err := s.SweepSessions(ctx); err != nil {
			t.Fatal(err)
		}
		if err := refused(token); err != ErrSessionExpired {
			t.Fatalf("after the sweep: got %v, want expired", err)
		}
	})
	t.Run("signed out", func(t *testing.T) {
		token := issue(member.ID, time.Hour)
		if err := s.Revoke(requestWithToken(s, token)); err != nil {
			t.Fatal(err)
		}
		if err := refused(token); err != ErrNoSession {
			t.Fatalf("got %v, want the plain refusal", err)
		}
	})
	t.Run("signed out, then past its expiry", func(t *testing.T) {
		token := issue(member.ID, 2*time.Second)
		if err := s.Revoke(requestWithToken(s, token)); err != nil {
			t.Fatal(err)
		}
		time.Sleep(2200 * time.Millisecond)
		// Another sign-out prunes old records: this one is kept past its expiry.
		if err := s.Revoke(requestWithToken(s, issue(member.ID, time.Hour))); err != nil {
			t.Fatal(err)
		}
		if err := refused(token); err != ErrNoSession {
			t.Fatalf("got %v, want the plain refusal", err)
		}
	})
	t.Run("an idle session signed out with the others is a sign-out, not an expiry", func(t *testing.T) {
		keep := issue(member.ID, time.Hour)
		token := issue(member.ID, time.Hour)
		idle(token)
		if _, err := s.Authenticate(requestWithToken(s, keep)); err != nil {
			t.Fatal(err)
		}
		// What POST /api/auth/sessions/revoke-others does to the member's sessions other than the current one.
		rows, err := p.Query(ctx, `SELECT jti, expires_at FROM user_sessions WHERE user_id = $1 AND jti <> $2`, member.ID, claimsID(t, s, keep))
		if err != nil {
			t.Fatal(err)
		}
		var jtis []string
		var expires []time.Time
		for rows.Next() {
			var jti string
			var exp time.Time
			if err := rows.Scan(&jti, &exp); err != nil {
				t.Fatal(err)
			}
			jtis, expires = append(jtis, jti), append(expires, exp)
		}
		rows.Close()
		if err := EndSessions(ctx, p, jtis, expires, false); err != nil {
			t.Fatal(err)
		}
		if err := refused(token); err != ErrNoSession {
			t.Fatalf("got %v, want the plain refusal", err)
		}
	})
	t.Run("an idle session of a disabled account", func(t *testing.T) {
		token := issue(member.ID, time.Hour)
		idle(token)
		if err := SetDisabled(ctx, p, member.ID, true); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = SetDisabled(ctx, p, member.ID, false) }()
		if err := refused(token); err != ErrNoSession {
			t.Fatalf("got %v, want the plain refusal", err)
		}
	})
	t.Run("an expired token after a password change", func(t *testing.T) {
		token := issue(admin.ID, -time.Minute)
		if _, err := p.Exec(ctx, `UPDATE users SET token_version = token_version + 1 WHERE id = $1`, admin.ID); err != nil {
			t.Fatal(err)
		}
		if err := refused(token); err != ErrNoSession {
			t.Fatalf("got %v, want the plain refusal", err)
		}
	})
	t.Run("a session nobody knows", func(t *testing.T) {
		if err := refused(issue(uuid.New(), -time.Minute)); err != ErrNoSession {
			t.Fatalf("got %v, want the plain refusal", err)
		}
	})
}

func claimsID(t *testing.T, s *Sessions, token string) string {
	t.Helper()
	claims, err := s.parseToken(token)
	if err != nil {
		t.Fatal(err)
	}
	return claims.ID
}

// A cookie kept past its token's expiry (cookieGrace) lets the server say "expired" once, authenticates no route,
// and is gone after the grace: then the browser sends nothing and the plain refusal has no header.
func TestAnExpiredCookieAuthenticatesNothingAndIsGoneAfterTheGrace(t *testing.T) {
	p, _, member := authFixture(t)
	s := &Sessions{DB: p, Secret: strings.Repeat("k", 32), TTL: -time.Hour} // the token ended an hour ago
	rec := httptest.NewRecorder()
	if err := s.Start(rec, member, 0); err != nil {
		t.Fatal(err)
	}
	cookie := rec.Result().Cookies()[0]
	// One hour after the token ran out the browser still holds the cookie (24h - 1h of life left).
	if want := 23 * time.Hour; time.Duration(cookie.MaxAge)*time.Second != want {
		t.Fatalf("cookie life %v, want %v", time.Duration(cookie.MaxAge)*time.Second, want)
	}
	r := httptest.NewRequest(http.MethodGet, "/", nil)
	r.AddCookie(cookie)
	if _, _, err := s.AuthenticateRequest(r); err != ErrSessionExpired {
		t.Fatalf("an expired cookie answers %v, want expired", err)
	}
	reached := false
	guarded := s.RequireUser(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached = true }))
	out := httptest.NewRecorder()
	guarded.ServeHTTP(out, r)
	if reached || out.Code != http.StatusUnauthorized || out.Header().Get("Mnema-Session-State") != "expired" {
		t.Fatalf("route behind RequireUser: reached=%v status=%d state=%q", reached, out.Code, out.Header().Get("Mnema-Session-State"))
	}
	// Nothing else takes it for a session: sockets, TURN credentials, the session list.
	if id, exp := s.SessionClaims(r); id != "" || !exp.IsZero() {
		t.Fatalf("SessionClaims accepted an expired token: %q %v", id, exp)
	}
	if _, _, _, ok := s.SessionBinding(r); ok {
		t.Fatal("SessionBinding accepted an expired token")
	}
	// 25 hours after the token ran out the cookie is gone: the request carries nothing and the refusal has no header.
	if _, _, err := s.AuthenticateRequest(httptest.NewRequest(http.MethodGet, "/", nil)); err != ErrNoSession {
		t.Fatalf("without the cookie: %v, want the plain refusal", err)
	}
}
