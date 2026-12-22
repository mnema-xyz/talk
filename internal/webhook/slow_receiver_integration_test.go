//go:build integration

package webhook

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// One receiver that never answers must not hold up the others: its backlog
// would otherwise occupy every worker for a full request timeout per event
// (the queue hands out the oldest due row first), and the healthy webhook
// waits for the whole backlog.
func TestASlowReceiverDoesNotDelayAnotherWebhook(t *testing.T) {
	f := newFixture(t)
	hang := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(5 * time.Second):
		}
	}))
	t.Cleanup(hang.Close)
	fast := newBodies(t)
	slowHook := f.outgoing(hang.URL)
	fastHook := f.outgoing(fast.URL)

	f.seed(slowHook.ID, 20) // older, so claimed first
	f.seed(fastHook.ID, 1)

	d := newTestDispatcher(f.p, loopbackClient(), "test") // 1 s client timeout: a hanging receiver costs 1 s an event
	shutdownGrace = 100 * time.Millisecond
	f.run(d)
	start := time.Now()
	waitFor(t, "the healthy webhook's delivery", func() bool { return len(fast.all()) == 1 })
	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("the healthy webhook waited %v behind the backlog of a hanging one", took)
	}
}
