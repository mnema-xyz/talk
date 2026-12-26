package httpx

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/gorilla/websocket"
	"github.com/mnema-xyz/talk/v4/internal/metrics"
)

func TestMetricsMiddlewareLabelsByRoutePattern(t *testing.T) {
	r := chi.NewRouter()
	r.Use(Metrics)
	r.Get("/things/{id}", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	r.Get("/upgrade", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusSwitchingProtocols) })

	for _, id := range []string{"1", "2", "3"} {
		r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/things/"+id, nil))
	}
	r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/upgrade", nil))
	r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/nope/123", nil))

	if got := metrics.HTTPRequests.With("/things/{id}", "4xx").Load(); got != 3 {
		t.Fatalf("pattern count = %d, want 3 (raw ids must not become labels)", got)
	}
	if metrics.HTTPRequests.With("/upgrade", "1xx").Load() != 1 {
		t.Fatal("upgrade not counted")
	}
	if metrics.HTTPRequests.With("unmatched", "4xx").Load() < 1 {
		t.Fatal("unmatched route not counted")
	}
	if metrics.HTTPInflight.Load() != 0 {
		t.Fatalf("in flight = %d after requests finished", metrics.HTTPInflight.Load())
	}
}

func TestMetricsMiddlewareWithoutRouter(t *testing.T) {
	h := Metrics(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {}))
	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/bare", nil))
	if metrics.HTTPRequests.With("unmatched", "2xx").Load() < 1 {
		t.Fatal("request without a router not counted")
	}
}

func TestRateLimitHitsAreCountedByLimiterName(t *testing.T) {
	named := NewRateLimiter(1, time.Minute).Named("test-named")
	unnamed := NewRateLimiter(1, time.Minute)
	key := func(*http.Request) string { return "k" }
	ok := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {})
	for _, h := range []http.Handler{named.By(key)(ok), unnamed.By(key)(ok)} {
		for range 3 {
			h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/", nil))
		}
	}
	if got := metrics.RateLimitHits.With("test-named").Load(); got != 2 {
		t.Fatalf("named hits = %d, want 2", got)
	}
	before := metrics.RateLimitHits.With("other").Load()
	WriteRateLimited(httptest.NewRecorder(), time.Second)
	if metrics.RateLimitHits.With("other").Load() != before+1 {
		t.Fatal("direct WriteRateLimited not counted")
	}
}

func TestMetricsCountsRealWebSocketUpgradeAsInformational(t *testing.T) {
	r := chi.NewRouter()
	r.Use(Metrics)
	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	r.Get("/ws-metrics-test", func(w http.ResponseWriter, req *http.Request) {
		c, err := up.Upgrade(w, req, nil)
		if err != nil {
			return
		}
		_ = c.Close()
	})
	srv := httptest.NewServer(r)
	defer srv.Close()

	c, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+"/ws-metrics-test", nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = c.Close()

	deadline := time.Now().Add(2 * time.Second)
	for metrics.HTTPRequests.With("/ws-metrics-test", "1xx").Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if metrics.HTTPRequests.With("/ws-metrics-test", "1xx").Load() != 1 {
		t.Fatal("hijacked upgrade not counted as 1xx")
	}
	if metrics.HTTPRequests.With("/ws-metrics-test", "2xx").Load() != 0 {
		t.Fatal("hijacked upgrade counted as 2xx")
	}
}

// A secret in the URL (an invite code) never becomes a metric label, whether
// the route matched (its pattern is the label) or not ("unmatched").
func TestMetricsLabelsNeverCarryURLSecrets(t *testing.T) {
	const code = "SecretInviteCode123"
	r := chi.NewRouter()
	r.Use(Metrics)
	r.Get("/invite/{code}", func(w http.ResponseWriter, _ *http.Request) {})
	r.Get("/api/invites/{code}", func(w http.ResponseWriter, _ *http.Request) {})
	for _, p := range []string{"/invite/" + code, "/api/invites/" + code, "/join/" + code} {
		r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, p, nil))
	}
	var b strings.Builder
	metrics.WriteInstruments(&b)
	if !strings.Contains(b.String(), `/invite/{code}`) {
		t.Fatal("the route pattern is not in the output, so the check below proves nothing")
	}
	if strings.Contains(b.String(), code) {
		t.Fatalf("an invite code reached the metrics output")
	}
	if metrics.HTTPRequests.With("/invite/{code}", "2xx").Load() < 1 {
		t.Fatal("share-page route not counted by pattern")
	}
}
