package httpx

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/mnema-xyz/talk/v4/internal/db"
)

// No free database connection is a passing condition: the client is told to
// come back, in every error shape the server speaks.
func TestABusyDatabaseAnswers503WithRetryAfter(t *testing.T) {
	busy := fmt.Errorf("load permissions: %w", db.ErrBusy)
	fail := func(err error) HandlerFunc {
		return func(http.ResponseWriter, *http.Request) error { return err }
	}
	for name, h := range map[string]http.Handler{
		"handler":         Handle(fail(busy)),
		"wrapped failure": Handle(fail(ErrServer(busy))),
		"bot API":         HandleDiscord(fail(busy)),
		"middleware":      http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { WriteError(w, busy) }),
	} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/", nil))
		if w.Code != http.StatusServiceUnavailable || w.Header().Get("Retry-After") == "" {
			t.Errorf("%s: %d, Retry-After %q, want 503 with a wait", name, w.Code, w.Header().Get("Retry-After"))
		}
	}
}
