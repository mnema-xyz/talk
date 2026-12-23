package perm

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mnema-xyz/talk/v3/internal/db"
)

// Questions that queued behind a load which found no free connection share
// its answer instead of waiting for a connection one after the other; a later
// question loads again.
func TestQueuedQuestionsShareABusyAnswer(t *testing.T) {
	const queued = 8
	var loads atomic.Int32
	loading, answer := make(chan struct{}), make(chan struct{})
	svc := NewServiceFrom(func(context.Context, time.Time) (*Snapshot, error) {
		if loads.Add(1) == 1 {
			close(loading)
			<-answer
		}
		return nil, db.ErrBusy
	})
	var asked atomic.Int32
	svc.now = func() time.Time { asked.Add(1); return time.Now() }

	var wg sync.WaitGroup
	ask := func() {
		defer wg.Done()
		if _, err := svc.Snapshot(context.Background()); !db.IsBusy(err) {
			t.Errorf("answer %v, want busy", err)
		}
	}
	wg.Add(1)
	go ask()
	<-loading
	before := asked.Load()
	wg.Add(queued)
	for range queued {
		go ask()
	}
	// Each reads the clock as it queues; one that never does has not queued.
	for wait := time.Now().Add(10 * time.Second); asked.Load() < before+queued && time.Now().Before(wait); {
		time.Sleep(time.Millisecond)
	}
	close(answer)
	wg.Wait()
	if n := loads.Load(); n != 1 {
		t.Fatalf("%d loads, want the one the others queued behind", n)
	}
	if _, err := svc.Snapshot(context.Background()); !db.IsBusy(err) || loads.Load() != 2 {
		t.Fatalf("a later question: %v after %d loads, want a second load", err, loads.Load())
	}
}
