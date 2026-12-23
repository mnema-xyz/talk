package push

import (
	"sync"
	"time"

	"github.com/google/uuid"
)

// failurePause is how long after a counted failure the next one without an
// answer from the push service counts. maxFailures of them in a row end a
// subscription, and a member has to turn push on again by hand, so an outage
// of some days must not add up to that.
const failurePause = 24 * time.Hour

// failurePace remembers when a subscription's last such failure was counted.
// It is in memory: after a restart the next failure counts at once. The zero
// value is ready to use, and it is safe for concurrent use.
type failurePace struct {
	mu      sync.Mutex
	counted map[uuid.UUID]time.Time
}

// counts reports whether a failure at now counts, and notes it when it does.
func (p *failurePace) counts(id uuid.UUID, now time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if last, ok := p.counted[id]; ok && now.Sub(last) < failurePause {
		return false
	}
	if p.counted == nil {
		p.counted = map[uuid.UUID]time.Time{}
	}
	p.counted[id] = now
	return true
}

// forget starts over for a subscription that works again or is gone.
func (p *failurePace) forget(id uuid.UUID) {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.counted, id)
}

// sweep drops what no longer holds a failure back.
func (p *failurePace) sweep(now time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for id, last := range p.counted {
		if now.Sub(last) >= failurePause {
			delete(p.counted, id)
		}
	}
}
