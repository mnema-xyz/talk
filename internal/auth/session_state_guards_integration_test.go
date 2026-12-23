//go:build integration

package auth

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/mnema-xyz/talk/v3/internal/db"
)

func sessionsFor(p *db.Pool) *Sessions {
	return &Sessions{DB: p, Secret: strings.Repeat("k", 32), TTL: time.Hour}
}

func issueFor(t *testing.T, s *Sessions, id uuid.UUID, ttl time.Duration) string {
	t.Helper()
	var tv int
	if err := s.DB.QueryRow(context.Background(), `SELECT token_version FROM users WHERE id = $1`, id).Scan(&tv); err != nil {
		t.Fatal(err)
	}
	token, err := IssueToken(id, tv, s.Secret, ttl)
	if err != nil {
		t.Fatal(err)
	}
	return token
}

// A session that answers the plain refusal or the "expired" one.
func refusalOf(s *Sessions, token string) error {
	_, _, err := s.AuthenticateRequest(requestWithToken(s, token))
	return err
}

// Make every session of the member idle for longer than the limit.
func makeIdle(t *testing.T, p *db.Pool, jti string) {
	t.Helper()
	if _, err := p.Exec(context.Background(), `UPDATE user_sessions SET last_active_at = NOW() - INTERVAL '400 days' WHERE jti = $1`, jti); err != nil {
		t.Fatal(err)
	}
}

// A sign-out is never turned into an expiry by the sweep, whichever of the two comes first.
func TestASweepNeverTurnsASignOutIntoAnExpiry(t *testing.T) {
	p, _, member := authFixture(t)
	ctx := context.Background()
	s := sessionsFor(p)

	t.Run("the sign-out is recorded first, the session row is still there and idle", func(t *testing.T) {
		token := issueFor(t, s, member.ID, time.Hour)
		if _, err := s.Authenticate(requestWithToken(s, token)); err != nil {
			t.Fatal(err)
		}
		jti := claimsID(t, s, token)
		// The state Revoke could leave between its two statements (or after the second failed).
		if _, err := p.Exec(ctx, `INSERT INTO revoked_sessions (jti, expires_at) SELECT $1, expires_at FROM user_sessions WHERE jti = $1`, jti); err != nil {
			t.Fatal(err)
		}
		makeIdle(t, p, jti)
		if err := refusalOf(s, token); err != ErrNoSession {
			t.Fatalf("before the sweep: got %v, want the plain refusal", err)
		}
		if _, err := s.SweepSessions(ctx); err != nil {
			t.Fatal(err)
		}
		if err := refusalOf(s, token); err != ErrNoSession {
			t.Fatalf("after the sweep: got %v, want the plain refusal", err)
		}
	})

	t.Run("the sweep ended the idle session first, the sign-out comes after", func(t *testing.T) {
		token := issueFor(t, s, member.ID, time.Hour)
		if _, err := s.Authenticate(requestWithToken(s, token)); err != nil {
			t.Fatal(err)
		}
		makeIdle(t, p, claimsID(t, s, token))
		if _, err := s.SweepSessions(ctx); err != nil {
			t.Fatal(err)
		}
		if err := refusalOf(s, token); err != ErrSessionExpired {
			t.Fatalf("after the sweep: got %v, want expired", err)
		}
		if err := s.Revoke(requestWithToken(s, token)); err != nil {
			t.Fatal(err)
		}
		if err := refusalOf(s, token); err != ErrNoSession {
			t.Fatalf("after the sign-out: got %v, want the plain refusal", err)
		}
	})

	t.Run("sign-out and sweep at the same time, in either order", func(t *testing.T) {
		for i := 0; i < 40; i++ {
			token := issueFor(t, s, member.ID, time.Hour)
			if _, err := s.Authenticate(requestWithToken(s, token)); err != nil {
				t.Fatal(err)
			}
			makeIdle(t, p, claimsID(t, s, token))
			var wg sync.WaitGroup
			start := make(chan struct{})
			wg.Add(2)
			go func() {
				defer wg.Done()
				<-start
				if err := s.Revoke(requestWithToken(s, token)); err != nil {
					t.Errorf("round %d: the sign-out failed: %v", i, err)
				}
			}()
			go func() {
				defer wg.Done()
				<-start
				if _, err := s.SweepSessions(ctx); err != nil {
					t.Errorf("round %d: the sweep failed: %v", i, err)
				}
			}()
			close(start)
			wg.Wait()
			if err := refusalOf(s, token); err != ErrNoSession {
				t.Fatalf("round %d: got %v, want the plain refusal after a deliberate sign-out", i, err)
			}
		}
	})

	t.Run("the sweep alone still says expired for what it ended", func(t *testing.T) {
		token := issueFor(t, s, member.ID, time.Hour)
		if _, err := s.Authenticate(requestWithToken(s, token)); err != nil {
			t.Fatal(err)
		}
		makeIdle(t, p, claimsID(t, s, token))
		if _, err := s.SweepSessions(ctx); err != nil {
			t.Fatal(err)
		}
		if err := refusalOf(s, token); err != ErrSessionExpired {
			t.Fatalf("got %v, want expired", err)
		}
	})
}

// The other ways an account's sessions end do not go through the revoked record
// at all: a record the sweep wrote (idle) must not make them "expired".
func TestOtherEndsOfASessionStayPlainAfterTheSweepWroteAnIdleRecord(t *testing.T) {
	p, _, member := authFixture(t)
	ctx := context.Background()
	s := sessionsFor(p)
	idleRecord := func(t *testing.T) string {
		token := issueFor(t, s, member.ID, time.Hour)
		if _, err := s.Authenticate(requestWithToken(s, token)); err != nil {
			t.Fatal(err)
		}
		makeIdle(t, p, claimsID(t, s, token))
		if _, err := s.SweepSessions(ctx); err != nil {
			t.Fatal(err)
		}
		if err := refusalOf(s, token); err != ErrSessionExpired {
			t.Fatalf("setup: got %v, want expired", err)
		}
		return token
	}
	t.Run("a ban or disabled account", func(t *testing.T) {
		token := idleRecord(t)
		if err := SetDisabled(ctx, p, member.ID, true); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = SetDisabled(ctx, p, member.ID, false) }()
		if err := refusalOf(s, token); err != ErrNoSession {
			t.Fatalf("got %v, want the plain refusal", err)
		}
	})
	t.Run("a password change, a kick or sign out everywhere (token version)", func(t *testing.T) {
		token := idleRecord(t)
		if _, err := p.Exec(ctx, `UPDATE users SET token_version = token_version + 1 WHERE id = $1`, member.ID); err != nil {
			t.Fatal(err)
		}
		if err := refusalOf(s, token); err != ErrNoSession {
			t.Fatalf("got %v, want the plain refusal", err)
		}
	})
	t.Run("an erased account", func(t *testing.T) {
		token := idleRecord(t)
		if _, err := p.Exec(ctx, `DELETE FROM users WHERE id = $1`, member.ID); err != nil {
			t.Fatal(err)
		}
		if err := refusalOf(s, token); err != ErrNoSession {
			t.Fatalf("got %v, want the plain refusal", err)
		}
	})
}

// A lookup that fails never answers "expired" (the client would keep the unsent
// text): a database error gives the plain refusal. So does a token of another issuer.
func TestARefusalThatCannotBeChecked_IsThePlainOne(t *testing.T) {
	p, _, member := authFixture(t)
	s := sessionsFor(p)

	t.Run("a database error", func(t *testing.T) {
		// The users relation of this pool has no columns the lookup needs: a real SQL error.
		schema := "auth_drift_" + strings.ReplaceAll(uuid.NewString(), "-", "")
		if _, err := p.Exec(context.Background(), "CREATE SCHEMA "+schema); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _, _ = p.Exec(context.Background(), "DROP SCHEMA "+schema+" CASCADE") })
		if _, err := p.Exec(context.Background(), "CREATE VIEW "+schema+".users AS SELECT NULL::uuid AS id"); err != nil {
			t.Fatal(err)
		}
		cfg := p.Config().Copy()
		cfg.ConnConfig.RuntimeParams["search_path"] = schema + ",public"
		pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(pool.Close)
		broken := sessionsFor(&db.Pool{Pool: pool})
		// Without the error this token would answer expired (it ended by age alone).
		token := issueFor(t, s, member.ID, -time.Minute)
		if err := refusalOf(s, token); err != ErrSessionExpired {
			t.Fatalf("control: got %v, want expired", err)
		}
		if err := refusalOf(broken, token); err != ErrNoSession {
			t.Fatalf("a failing lookup answered %v, want the plain refusal", err)
		}
	})

	t.Run("a token of another issuer", func(t *testing.T) {
		now := time.Now()
		claims := Claims{UserID: member.ID, RegisteredClaims: jwt.RegisteredClaims{
			Issuer: "somebody-else", Subject: member.ID.String(), ID: uuid.NewString(),
			IssuedAt: jwt.NewNumericDate(now.Add(-2 * time.Hour)), ExpiresAt: jwt.NewNumericDate(now.Add(-time.Hour)),
		}}
		token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString([]byte(s.Secret))
		if err != nil {
			t.Fatal(err)
		}
		if err := refusalOf(s, token); err != ErrNoSession {
			t.Fatalf("got %v, want the plain refusal", err)
		}
		claims.Issuer = issuer
		token, _ = jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString([]byte(s.Secret))
		if err := refusalOf(s, token); err != ErrSessionExpired {
			t.Fatalf("control (right issuer): got %v, want expired", err)
		}
	})
}
