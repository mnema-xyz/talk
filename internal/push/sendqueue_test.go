package push

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
)

func jobFor(member uuid.UUID) job { return job{target: target{id: uuid.New(), userID: member}} }

func waitFor(t *testing.T, ok func() bool, what string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if ok() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func TestMembersTakeTurnsInTheSendQueue(t *testing.T) {
	q := newSendQueue()
	busy, quiet := uuid.New(), uuid.New()
	for range 5 {
		q.add(jobFor(busy))
	}
	q.add(jobFor(quiet))
	var order []uuid.UUID
	for {
		j, ok := q.take()
		if !ok {
			break
		}
		order = append(order, j.target.userID)
	}
	if len(order) != 3 || order[0] != busy || order[1] != quiet || order[2] != busy {
		t.Fatalf("taken for %v, want busy, quiet, busy and then nothing: busy has its %d senders", order, memberSenders)
	}
	q.done(busy)
	if j, ok := q.take(); !ok || j.target.userID != busy {
		t.Fatal("a freed sender does not get the member's next push")
	}
}

func TestAMemberFillsOnlyTheirShareOfTheSendQueue(t *testing.T) {
	q := newSendQueue()
	busy := uuid.New()
	for i := range memberQueued + 1 {
		if got, want := q.add(jobFor(busy)), i < memberQueued; got != want {
			t.Fatalf("push %d of one member queued: %v, want %v", i+1, got, want)
		}
	}
	for q.size < maxQueued {
		if !q.add(jobFor(uuid.New())) {
			t.Fatalf("another member's push refused with %d queued", q.size)
		}
	}
	if q.add(jobFor(uuid.New())) {
		t.Fatal("the queue takes more than its limit")
	}
	members := 0
	for {
		j, ok := q.take()
		if !ok {
			break
		}
		members++
		q.done(j.target.userID)
	}
	if members != maxQueued || len(q.members) != 0 || q.size != 0 {
		t.Fatalf("%d pushes taken, %d members and %d pushes left behind", members, len(q.members), q.size)
	}
}

// A push service that asks for a later try is asked later; the sender works
// on meanwhile.
func TestASenderDoesNotWaitForTheRetry(t *testing.T) {
	service := newPushService(t, http.StatusServiceUnavailable)
	s := &Service{Sender: &Sender{Keys: testKeys(t), Subject: "mailto:ops@example.com", HTTP: service.Client()}, RetryWait: 3 * time.Second}
	s.init()
	to := targetFor(service, newBrowser(t))
	to.userID = uuid.New()
	s.queue([]target{to}, []byte("x"), Options{TTL: time.Minute, Timeout: 30 * time.Second})
	j, _ := s.jobs.take()
	s.deliver(context.Background(), j)
	s.jobs.done(to.userID)
	if _, ok := s.jobs.take(); ok || s.jobs.size != 1 {
		t.Fatalf("the retry is due at once, or lost: %d queued", s.jobs.size)
	}
	var again job
	waitFor(t, func() (ok bool) { again, ok = s.jobs.take(); return ok }, "the retry")
	if !again.retried || again.target.id != j.target.id {
		t.Fatalf("got %+v, want the same push marked as retried", again)
	}
}
