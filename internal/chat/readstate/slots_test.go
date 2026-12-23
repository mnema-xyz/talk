package readstate

import (
	"context"
	"errors"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/mnema-xyz/talk/v3/internal/auth"
	"github.com/mnema-xyz/talk/v3/internal/httpx"
)

func TestOneMemberCountsAtMostTwoSummariesAtOnce(t *testing.T) {
	var s countSlots
	alice, bob := uuid.New(), uuid.New()
	var running, most, finished atomic.Int32
	for range maxCountsPerUser + maxWaitingPerUser {
		go func() {
			done, err := s.acquire(context.Background(), alice)
			if err != nil {
				t.Errorf("a waiting request was refused: %v", err)
				finished.Add(1)
				return
			}
			n := running.Add(1)
			for m := most.Load(); n > m && !most.CompareAndSwap(m, n); m = most.Load() {
			}
			time.Sleep(5 * time.Millisecond)
			running.Add(-1)
			done()
			finished.Add(1)
		}()
	}
	done, err := s.acquire(context.Background(), bob)
	if err != nil {
		t.Fatalf("another member waits for alice: %v", err)
	}
	done()
	for deadline := time.Now().Add(10 * time.Second); finished.Load() < maxCountsPerUser+maxWaitingPerUser; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the waiting requests did not get their turn")
		}
	}
	if most.Load() != maxCountsPerUser {
		t.Errorf("%d summaries ran at once, want %d", most.Load(), maxCountsPerUser)
	}
	if len(s.users) != 0 {
		t.Errorf("%d members are still tracked", len(s.users))
	}
}

func TestAWaitingSummaryEndsWithItsRequestAndTheQueueIsBounded(t *testing.T) {
	var s countSlots
	alice := uuid.New()
	for range maxCountsPerUser {
		if _, err := s.acquire(context.Background(), alice); err != nil {
			t.Fatal(err)
		}
	}
	gone, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := s.acquire(gone, alice); !errors.Is(err, context.Canceled) {
		t.Fatalf("the client left while it waited: %v", err)
	}
	if n := s.users[alice].present; n != maxCountsPerUser {
		t.Fatalf("%d requests are counted after one left, want %d", n, maxCountsPerUser)
	}
	s.users[alice].present = maxCountsPerUser + maxWaitingPerUser
	_, err := s.acquire(context.Background(), alice)
	if ae, ok := httpx.AsAPIError(err); !ok || ae.Status != http.StatusTooManyRequests {
		t.Fatalf("a full queue: %v", err)
	}
}

func TestAPanicGivesThePlaceBack(t *testing.T) {
	alice := &auth.User{ID: uuid.New()}
	func() {
		defer func() { _ = recover() }()
		_, _ = API{}.countUnread(context.Background(), alice) // no database
		t.Error("the summary did not panic")
	}()
	if counting.users[alice.ID] != nil {
		t.Error("the place is still taken")
	}
}
