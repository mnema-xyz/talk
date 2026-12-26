package httpx

import (
	"context"
	"net/http"
	"sync"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/metrics"
)

// inFlightWait is how long a request waits for one of the shared places.
var inFlightWait = 15 * time.Second

// inFlightRetry is the wait a refused request is told: when a place comes free
// is not known, so the client asks again soon.
const inFlightRetry = 5 * time.Second

// InFlight bounds how many requests run at the same time, per key (a member, a
// webhook) and in total. A RateLimiter counts how many start in a window; a
// request that holds memory for as long as its client keeps sending needs this
// bound too.
type InFlight struct {
	name   string
	perKey int
	places chan struct{}
	mu     sync.Mutex
	keys   map[string]int
}

// NewInFlight allows perKey requests per key and total altogether. name labels
// the refusals in the metrics.
func NewInFlight(name string, perKey, total int) *InFlight {
	return &InFlight{name: name, perKey: perKey, places: make(chan struct{}, total), keys: map[string]int{}}
}

// Acquire takes a place until the returned func is called; a nil InFlight has
// room for everybody. A key that already
// holds all of its places is refused at once (429); when the shared places are
// taken, the request waits a moment for one before it is refused (503).
func (f *InFlight) Acquire(ctx context.Context, key string) (func(), error) {
	if f == nil {
		return func() {}, nil
	}
	if !f.enter(key) {
		metrics.RateLimitHits.With(f.name).Inc()
		refused := NewAPIError(http.StatusTooManyRequests, CodeRateLimited, "too many requests at the same time; wait until one is done")
		refused.RetryAfter = inFlightRetry
		return nil, refused
	}
	timer := time.NewTimer(inFlightWait)
	defer timer.Stop()
	select {
	case f.places <- struct{}{}:
		return sync.OnceFunc(func() {
			<-f.places
			f.leave(key)
		}), nil
	case <-ctx.Done():
		f.leave(key)
		return nil, ctx.Err()
	case <-timer.C:
		f.leave(key)
		metrics.RateLimitHits.With(f.name).Inc()
		return nil, ErrUnavailable("the server is busy, try again shortly")
	}
}

func (f *InFlight) enter(key string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.keys[key] >= f.perKey {
		return false
	}
	f.keys[key]++
	return true
}

func (f *InFlight) leave(key string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.keys[key]--; f.keys[key] <= 0 {
		delete(f.keys, key)
	}
}

// By holds a place while a request runs; refuse writes the error of a request
// that gets none (WriteError, or WriteDiscordError for the bot API).
func (f *InFlight) By(key func(*http.Request) string, refuse func(http.ResponseWriter, error)) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			release, err := f.Acquire(r.Context(), key(r))
			if err != nil {
				refuse(w, err)
				return
			}
			defer release()
			next.ServeHTTP(w, r)
		})
	}
}
