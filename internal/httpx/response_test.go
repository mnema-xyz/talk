package httpx

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestRetryAfterRoundsUpOnce(t *testing.T) {
	for d, want := range map[time.Duration]string{2 * time.Second: "2", 2100 * time.Millisecond: "3", time.Millisecond: "1"} {
		if got := retryAfterSeconds(d); got != want {
			t.Fatalf("%v -> %s, want %s", d, got, want)
		}
	}
}

// Only a session that ran out says so; every other 401 answers without the header.
func TestWriteErrorMarksExpiredSessionsOnly(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  *APIError
		want string
	}{
		{"expired", ErrSessionExpired("authentication required"), "expired"},
		{"any other", ErrUnauthorized("authentication required"), ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			WriteError(rec, tc.err)
			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("status = %d", rec.Code)
			}
			if got := rec.Header().Get(SessionStateHeader); got != tc.want {
				t.Fatalf("%s = %q, want %q", SessionStateHeader, got, tc.want)
			}
			if !strings.Contains(rec.Body.String(), `"code":"UNAUTHORIZED"`) {
				t.Fatalf("body = %s", rec.Body.String())
			}
		})
	}
}
