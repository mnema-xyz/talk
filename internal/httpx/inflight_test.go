package httpx

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// place takes one of f's places and gives it back when the test ends.
func place(t *testing.T, f *InFlight, key string) func() {
	t.Helper()
	release, err := f.Acquire(context.Background(), key)
	if err != nil {
		t.Fatalf("%s got no place: %v", key, err)
	}
	t.Cleanup(release)
	return release
}

func status(err error) int {
	if ae, ok := AsAPIError(err); ok {
		return ae.Status
	}
	return 0
}

func TestInFlightRefusesAKeyThatHoldsAllItsPlaces(t *testing.T) {
	f := NewInFlight("test", 2, 10)
	first := place(t, f, "a")
	place(t, f, "a")
	if _, err := f.Acquire(context.Background(), "a"); status(err) != http.StatusTooManyRequests {
		t.Fatalf("a third request at the same time: %v", err)
	}
	place(t, f, "b")
	first()
	first() // giving a place back twice frees it once
	place(t, f, "a")
	if _, err := f.Acquire(context.Background(), "a"); err == nil {
		t.Fatal("the place given back twice counted twice")
	}
}

func TestInFlightWaitsForASharedPlaceAndGivesUp(t *testing.T) {
	old := inFlightWait
	t.Cleanup(func() { inFlightWait = old })
	f := NewInFlight("test", 1, 1)
	release := place(t, f, "a")

	inFlightWait = time.Millisecond
	if _, err := f.Acquire(context.Background(), "b"); status(err) != http.StatusServiceUnavailable {
		t.Fatalf("all places taken: %v", err)
	}
	gone, cancel := context.WithCancel(context.Background())
	cancel()
	inFlightWait = time.Minute
	if _, err := f.Acquire(gone, "b"); !errors.Is(err, context.Canceled) {
		t.Fatalf("the client left while it waited: %v", err)
	}
	time.AfterFunc(5*time.Millisecond, release)
	place(t, f, "b") // neither refusal kept b's own place
}

func TestInFlightMiddlewareHoldsThePlaceWhileTheRequestRuns(t *testing.T) {
	f := NewInFlight("test", 1, 5)
	key := func(r *http.Request) string { return r.Header.Get("Key") }
	started, finish := make(chan struct{}), make(chan struct{})
	h := f.By(key, WriteError)(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		started <- struct{}{}
		<-finish
	}))
	serve := func() *httptest.ResponseRecorder {
		w, r := httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/", nil)
		r.Header.Set("Key", "a")
		h.ServeHTTP(w, r)
		return w
	}
	done := make(chan struct{})
	go func() { serve(); close(done) }()
	<-started
	if w := serve(); w.Code != http.StatusTooManyRequests {
		t.Fatalf("a second request at the same time: %d", w.Code)
	}
	close(finish)
	<-done
	go func() { <-started }()
	if w := serve(); w.Code != http.StatusOK {
		t.Fatalf("after the first one ended: %d", w.Code)
	}
	if release, err := (*InFlight)(nil).Acquire(context.Background(), "a"); err != nil {
		t.Fatalf("no bound configured: %v", err)
	} else {
		release()
	}
}

// A bot reads the waiting time from the body, other clients from the header.
func TestInFlightTellsARefusedClientWhenToAskAgain(t *testing.T) {
	f := NewInFlight("test", 1, 5)
	place(t, f, "a")
	for name, tc := range map[string]struct {
		refuse func(http.ResponseWriter, error)
		body   string
	}{
		"web app": {WriteError, `"code":"RATE_LIMITED"`},
		"bot":     {WriteDiscordError, `"retry_after":5`},
	} {
		w := httptest.NewRecorder()
		f.By(func(*http.Request) string { return "a" }, tc.refuse)(http.NotFoundHandler()).ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/", nil))
		if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") != "5" || !strings.Contains(w.Body.String(), tc.body) {
			t.Errorf("%s: %d, Retry-After %q, %s", name, w.Code, w.Header().Get("Retry-After"), w.Body)
		}
	}
}

// A member who keeps many large JSON bodies half sent would fill the memory.
func TestLargeJSONBodiesInFlightAreBoundedPerAddress(t *testing.T) {
	old := largeJSONBodies
	t.Cleanup(func() { largeJSONBodies = old })
	largeJSONBodies = NewInFlight("test", 1, 5)
	release := place(t, largeJSONBodies, ClientIPKey(httptest.NewRequest(http.MethodPost, "/", nil)))

	h := MaxBody(DefaultMaxBody)(Handle(func(w http.ResponseWriter, r *http.Request) error {
		var in struct {
			Text string `json:"text"`
		}
		if err := DecodeJSON(r, &in); err != nil {
			return err
		}
		w.WriteHeader(http.StatusNoContent)
		return nil
	}))
	send := func(size int, announced bool) int {
		body := `{"text":"` + strings.Repeat("a", size-11) + `"}`
		r := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
		if !announced {
			r.ContentLength = -1
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code
	}
	for _, announced := range []bool{true, false} {
		if got := send(smallJSONBody, announced); got != http.StatusNoContent {
			t.Errorf("a small body (announced %v) is not counted, got %d", announced, got)
		}
		if got := send(smallJSONBody+1, announced); got != http.StatusTooManyRequests {
			t.Errorf("a large body (announced %v) with no place left: %d", announced, got)
		}
	}
	release()
	for _, announced := range []bool{true, false, true, false} {
		if got := send(smallJSONBody+1, announced); got != http.StatusNoContent {
			t.Errorf("a large body (announced %v) with a free place: %d", announced, got)
		}
	}
}
