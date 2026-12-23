package push

import (
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestAnOutageCountsOnceAnHour(t *testing.T) {
	var p failurePace
	id, now := uuid.New(), time.Now()
	for _, step := range []struct {
		after time.Duration
		want  bool
	}{{0, true}, {time.Minute, false}, {failurePause - time.Second, false}, {failurePause, true}, {failurePause + time.Minute, false}} {
		if got := p.counts(id, now.Add(step.after)); got != step.want {
			t.Errorf("a failure after %s counts: %v, want %v", step.after, got, step.want)
		}
	}
	if !p.counts(uuid.New(), now) {
		t.Error("another subscription's failure does not count")
	}
	p.forget(id)
	if !p.counts(id, now.Add(failurePause+time.Minute)) {
		t.Error("the first failure after a delivery does not count")
	}
	p.sweep(now.Add(2*failurePause + time.Minute))
	if len(p.counted) != 0 {
		t.Errorf("%d entries kept after they stopped mattering", len(p.counted))
	}
}
