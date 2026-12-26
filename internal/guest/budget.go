package guest

import (
	"net/http"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
)

// Budgets hang on the link, not on the guest or the connection: ten guests of
// one person have one share, and a dropped connection resets nothing.
const (
	// noiseBurst and noiseEvery bound what others hear or see of the guests of
	// one link besides their messages: reactions, typing, reports of a page about
	// its connection; and, counted by itself, joining and leaving.
	noiseBurst = 10
	noiseEvery = 5 * time.Second

	// fileBytes is what the guests of one link may load at once, and again
	// within each fileWindow: at most 2 GB in any hour.
	fileBytes  = 1 << 30
	fileWindow = time.Hour
)

// linkBudget is a bucket per link that fills again at a steady rate.
type linkBudget struct {
	size   float64
	refill float64 // per second
	now    func() time.Time
	mu     sync.Mutex
	m      map[uuid.UUID]*level
}

type level struct {
	left float64
	at   time.Time
}

func newLinkBudget(size float64, whole time.Duration) *linkBudget {
	return &linkBudget{size: size, refill: size / whole.Seconds(), now: time.Now, m: map[uuid.UUID]*level{}}
}

// take takes n from the link's bucket, or nothing and says how long until n
// would be there.
func (b *linkBudget) take(link uuid.UUID, n float64) (bool, time.Duration) {
	b.mu.Lock()
	defer b.mu.Unlock()
	now := b.now()
	l := b.m[link]
	if l == nil {
		b.forgetFull(now)
		l = &level{left: b.size, at: now}
		b.m[link] = l
	}
	l.left = min(b.size, l.left+now.Sub(l.at).Seconds()*b.refill)
	l.at = now
	if l.left < n {
		return false, time.Duration((n - l.left) / b.refill * float64(time.Second))
	}
	l.left -= n
	return true, 0
}

// forgetFull drops the buckets that are full again, so the map holds only the
// links used lately. It runs when a link is new, which needs a guest.
func (b *linkBudget) forgetFull(now time.Time) {
	for link, l := range b.m {
		if l.left+now.Sub(l.at).Seconds()*b.refill >= b.size {
			delete(b.m, link)
		}
	}
}

// MakeNoise charges one reaction, join, leave or typing notice to the link.
func (a *API) MakeNoise(link uuid.UUID) error {
	if ok, wait := a.noise.take(link, 1); !ok {
		e := httpx.ErrRateLimited()
		e.RetryAfter = wait
		return e
	}
	return nil
}

// MayMove charges a guest's join or leave to the link. It has a share of its
// own: others who type or react must not keep somebody out whose line dropped.
func (a *API) MayMove(link uuid.UUID) error {
	if ok, wait := a.moves.take(link, 1); !ok {
		e := httpx.ErrRateLimited()
		e.RetryAfter = wait
		return e
	}
	return nil
}

// CountFiles returns w charging what is written through it to the link's
// budget for files. It is counted while sending, so a file that is asked for
// ten times costs ten times and one that is broken off only what went out.
func (a *API) CountFiles(w http.ResponseWriter, link uuid.UUID) (http.ResponseWriter, error) {
	if ok, wait := a.files.take(link, 1); !ok {
		e := httpx.ErrRateLimited()
		e.RetryAfter = wait
		return nil, e
	}
	return &countedWriter{ResponseWriter: w, take: func(n int) bool { ok, _ := a.files.take(link, float64(n)); return ok }}, nil
}

// countedWriter hides the faster ways to copy (io.ReaderFrom) on purpose: each
// piece has to pass Write.
type countedWriter struct {
	http.ResponseWriter
	take func(n int) bool
}

func (c *countedWriter) Write(b []byte) (int, error) {
	if !c.take(len(b)) {
		return 0, http.ErrAbortHandler
	}
	return c.ResponseWriter.Write(b)
}
