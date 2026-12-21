package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/mnema-xyz/talk/v3/internal/httpx"
)

func TestMetricsEndpoint(t *testing.T) {
	handler := metricsHandler(nil)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/metrics", nil)

	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected status 200, got %d", rec.Code)
	}

	body := rec.Body.String()
	if !strings.Contains(body, "mnema_up 1") {
		t.Fatalf("expected metrics to contain mnema_up 1, got:\n%s", body)
	}
	if !strings.Contains(body, "go_goroutines") {
		t.Fatalf("expected metrics to contain go_goroutines, got:\n%s", body)
	}
	if !strings.Contains(body, "go_memstats_alloc_bytes") {
		t.Fatalf("expected metrics to contain go_memstats_alloc_bytes, got:\n%s", body)
	}
}

func TestMetricsRequiresBearerToken(t *testing.T) {
	const token = "test-metrics-token-0123456789"
	h := requireBearer(token, metricsHandler(nil), nil)
	for _, tc := range []struct {
		auth string
		want int
	}{
		{"", http.StatusUnauthorized},
		{"Bearer wrong", http.StatusUnauthorized},
		{token, http.StatusUnauthorized},
		{"Bearer " + token, http.StatusOK},
	} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/api/metrics", nil)
		if tc.auth != "" {
			req.Header.Set("Authorization", tc.auth)
		}
		h.ServeHTTP(rec, req)
		if rec.Code != tc.want {
			t.Fatalf("auth %q: got %d, want %d", tc.auth, rec.Code, tc.want)
		}
	}
}

func TestMetricsThrottlesWrongTokens(t *testing.T) {
	const token = "test-metrics-token-0123456789"
	h := requireBearer(token, metricsHandler(nil), httpx.NewRateLimiter(3, time.Minute))
	doFrom := func(addr, auth string) int {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/api/metrics", nil)
		req.RemoteAddr = addr
		req.Header.Set("Authorization", auth)
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	do := func(auth string) int { return doFrom("192.0.2.7:1234", auth) }
	// A correct token is never charged.
	for i := 0; i < 10; i++ {
		if c := do("Bearer " + token); c != http.StatusOK {
			t.Fatalf("right token: %d", c)
		}
	}
	for i := 0; i < 3; i++ {
		if c := do("Bearer wrong"); c != http.StatusUnauthorized {
			t.Fatalf("guess %d: %d", i, c)
		}
	}
	if c := do("Bearer wrong"); c != http.StatusTooManyRequests {
		t.Fatalf("guess past the limit: %d", c)
	}
	if c := do("Bearer " + token); c != http.StatusTooManyRequests {
		t.Fatalf("right token while throttled: %d", c)
	}
	// Throttled requests never reach the comparison, however often they come.
	for i := 0; i < 5; i++ {
		if c := do("Bearer " + token); c != http.StatusTooManyRequests {
			t.Fatalf("right token while throttled, attempt %d: %d", i, c)
		}
	}
	// Another client address has its own budget.
	if c := doFrom("198.51.100.9:1234", "Bearer "+token); c != http.StatusOK {
		t.Fatalf("right token from another address: %d", c)
	}
}
