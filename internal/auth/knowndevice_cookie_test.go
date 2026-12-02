package auth

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestKnownDeviceCookieLastsNinetyDaysOnTheSignInRoutes(t *testing.T) {
	s := &Sessions{Secure: true, Secret: secret, TTL: time.Hour}
	w := httptest.NewRecorder()
	s.MarkDevice(w, "alice", uuid.New(), 3)
	c := w.Result().Cookies()[0]
	if !strings.HasPrefix(c.Name, "mnema_dev_") || c.Path != "/api/auth" || !c.HttpOnly || !c.Secure {
		t.Fatalf("unexpected cookie scope: %+v", c)
	}
	if c.MaxAge != int((90 * 24 * time.Hour).Seconds()) {
		t.Fatalf("the cookie lives %d seconds, want 90 days", c.MaxAge)
	}
}

func TestForgetDevicesExpiresEveryKnownDeviceCookieAndNothingElse(t *testing.T) {
	s := &Sessions{Secure: true, Secret: secret, PreviousSecret: strings.Repeat("p", 32), TTL: time.Hour}
	old := &Sessions{Secret: s.PreviousSecret}
	marked := httptest.NewRecorder()
	s.MarkDevice(marked, "alice", uuid.New(), 1)
	s.MarkDevice(marked, "bob", uuid.New(), 1)
	old.MarkDevice(marked, "alice", uuid.New(), 1)

	r := httptest.NewRequest(http.MethodPost, "/api/auth/logout", nil)
	want := map[string]bool{}
	for _, c := range marked.Result().Cookies() {
		r.AddCookie(c)
		want[c.Name] = true
	}
	r.AddCookie(&http.Cookie{Name: s.CookieName(), Value: "session"})
	r.AddCookie(&http.Cookie{Name: "theme", Value: "dark"})

	w := httptest.NewRecorder()
	s.ForgetDevices(w, r)
	got := w.Result().Cookies()
	if len(got) != len(want) || len(want) != 3 {
		t.Fatalf("expired %d cookies, want the %d device cookies: %+v", len(got), len(want), got)
	}
	for _, c := range got {
		if !want[c.Name] || c.Value != "" || c.MaxAge != -1 || c.Path != "/api/auth" || !c.Secure {
			t.Fatalf("not an expiry of a device cookie: %+v", c)
		}
	}
}
