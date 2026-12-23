package auth

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// The cookie outlives its token by cookieGrace and no longer; signing out clears it at once.
func TestSessionCookieOutlivesItsTokenByOneDay(t *testing.T) {
	s := &Sessions{Secret: strings.Repeat("k", 32), TTL: 2 * time.Hour}
	rec := httptest.NewRecorder()
	if err := s.Start(rec, &User{ID: uuid.New()}, 0); err != nil {
		t.Fatal(err)
	}
	cookies := rec.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatalf("cookies = %v", cookies)
	}
	if got, want := time.Duration(cookies[0].MaxAge)*time.Second, 26*time.Hour; got != want {
		t.Fatalf("cookie lives %v, want token lifetime + 24h = %v", got, want)
	}
	if !cookies[0].HttpOnly || cookies[0].Path != "/" {
		t.Fatalf("cookie flags changed: %+v", cookies[0])
	}
	// The token inside still runs out on schedule.
	if claims, err := s.parseToken(cookies[0].Value); err != nil || time.Until(claims.ExpiresAt.Time) > 2*time.Hour {
		t.Fatalf("token lifetime: %v %v", claims, err)
	}
}

func TestEndClearsTheCookieAtOnce(t *testing.T) {
	s := &Sessions{Secret: strings.Repeat("k", 32), TTL: time.Hour}
	rec := httptest.NewRecorder()
	s.End(rec)
	cookies := rec.Result().Cookies()
	if len(cookies) != 1 || cookies[0].MaxAge >= 0 || cookies[0].Value != "" {
		t.Fatalf("sign-out cookie = %+v, want an expired empty cookie", cookies)
	}
}
