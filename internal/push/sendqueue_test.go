package push

import (
	"context"
	"fmt"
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
	q := newSendQueue(maxQueued, memberSenders)
	busy, quiet := uuid.New(), uuid.New()
	for range 5 {
		q.add(jobFor(busy))
	}
	q.add(jobFor(quiet))
	var order []uuid.UUID
	var last job
	for {
		j, ok := q.take()
		if !ok {
			break
		}
		last = j
		order = append(order, j.target.userID)
	}
	if len(order) != 3 || order[0] != busy || order[1] != quiet || order[2] != busy {
		t.Fatalf("taken for %v, want busy, quiet, busy and then nothing: busy has its %d senders", order, memberSenders)
	}
	q.done(last)
	if j, ok := q.take(); !ok || j.target.userID != busy {
		t.Fatal("a freed sender does not get the member's next push")
	}
}

func TestAMemberFillsOnlyTheirShareOfTheSendQueue(t *testing.T) {
	q := newSendQueue(maxQueued, memberSenders)
	busy := uuid.New()
	for i := range memberQueued + 1 {
		if got, want := q.add(jobFor(busy)), i < memberQueued; got != want {
			t.Fatalf("push %d of one member queued without a loss: %v, want %v", i+1, got, want)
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
		q.done(j)
	}
	if members != maxQueued || len(q.members) != 0 || q.size != 0 {
		t.Fatalf("%d pushes taken, %d members and %d pushes left behind", members, len(q.members), q.size)
	}
}

func TestAPushThatCanWaitIsTakenOnlyWhileThereIsRoom(t *testing.T) {
	q := newSendQueue(sendWorkers, memberSenders)
	for range maxQueued / 2 {
		if !q.addIfRoom(jobFor(uuid.New())) {
			t.Fatalf("refused with %d queued", q.size)
		}
	}
	stranger := uuid.New()
	if q.addIfRoom(jobFor(stranger)) || q.size != maxQueued/2 || q.members[stranger] != nil {
		t.Fatalf("a full enough queue takes it, or keeps a trace of the member: %d queued", q.size)
	}
	for range maxQueued / 2 {
		if !q.add(jobFor(uuid.New())) {
			t.Fatalf("an ordinary push lost its room with %d queued", q.size)
		}
	}
	j := takeOne(t, q)
	q.done(j)
	if q.addIfRoom(jobFor(uuid.New())) || q.size != maxQueued-1 {
		t.Fatalf("a free place in a queue that is over half full is taken: %d queued", q.size)
	}
}

func TestAPushThatCanWaitLeavesHalfOfTheMembersShare(t *testing.T) {
	q := newSendQueue(sendWorkers, memberSenders)
	member := uuid.New()
	for range memberQueued / 2 {
		if !q.addIfRoom(jobFor(member)) {
			t.Fatalf("refused with %d of the member's queued", q.size)
		}
	}
	if q.addIfRoom(jobFor(member)) {
		t.Fatal("it takes more than half of the member's share")
	}
	if !q.addIfRoom(jobFor(uuid.New())) {
		t.Fatal("another member is refused for it")
	}
	for range memberQueued / 2 {
		if !q.add(jobFor(member)) {
			t.Fatal("an ordinary push of the member lost its room")
		}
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
	s.deliver(context.Background(), s.jobs, j)
	s.jobs.done(j)
	if _, ok := s.jobs.take(); ok || s.jobs.size != 1 {
		t.Fatalf("the retry is due at once, or lost: %d queued", s.jobs.size)
	}
	var again job
	waitFor(t, func() (ok bool) { again, ok = s.jobs.take(); return ok }, "the retry")
	if !again.retried || again.target.id != j.target.id {
		t.Fatalf("got %+v, want the same push marked as retried", again)
	}
}

func jobTo(member, device uuid.UUID, topic string) job {
	return job{target: target{id: device, userID: member}, opts: Options{Topic: topic}}
}

func TestADeviceGetsOnePushAtATime(t *testing.T) {
	q := newSendQueue(sendWorkers, memberSenders)
	member, silent, good := uuid.New(), uuid.New(), uuid.New()
	for _, device := range []uuid.UUID{silent, silent, good} {
		q.add(jobTo(member, device, ""))
	}
	first, _ := q.take()
	if second, ok := q.take(); first.target.id != silent || !ok || second.target.id != good {
		t.Fatal("the other device waits for the silent one")
	}
	if _, ok := q.take(); ok {
		t.Fatal("a device got a second sender")
	}
	q.done(first)
	if next, ok := q.take(); !ok || next.target.id != silent {
		t.Fatal("the device does not get its next push after the first")
	}
}

func TestASilentDeviceDoesNotFillTheMembersShare(t *testing.T) {
	q := newSendQueue(sendWorkers, memberSenders)
	member, silent, good := uuid.New(), uuid.New(), uuid.New()
	for i := range memberQueued {
		q.add(jobTo(member, silent, fmt.Sprint(i)))
	}
	if q.add(jobTo(member, good, "new")) {
		t.Fatal("no push reported as dropped")
	}
	first, _ := q.take()
	second, ok := q.take()
	if !ok || first.opts.Topic != "1" || second.target.id != good {
		t.Fatalf("got %q and %q, want the silent device's second oldest push and the good device's", first.opts.Topic, second.opts.Topic)
	}
}

func TestTheQueueSendsNoMoreAtOnceThanItHasSenders(t *testing.T) {
	q := newSendQueue(2, memberSenders)
	for range 3 {
		q.add(jobFor(uuid.New()))
	}
	first, _ := q.take()
	q.take()
	if _, ok := q.take(); ok {
		t.Fatal("a third push is sent with two senders")
	}
	q.done(first)
	if _, ok := q.take(); !ok {
		t.Fatal("a freed sender gets nothing")
	}
}

func TestAPushReplacesWhatWaitsForTheSameDeviceAndTopic(t *testing.T) {
	q := newSendQueue(sendWorkers, memberSenders)
	member, device := uuid.New(), uuid.New()
	call := jobTo(member, device, "conversation")
	if q.replace(call) != 0 {
		t.Fatal("something replaced in an empty queue")
	}
	q.add(call)
	q.addLater(call, time.Hour)
	if n := q.replace(call); n != 2 || q.size != 0 || len(q.members) != 0 || len(q.turn) != 0 {
		t.Fatalf("%d replaced, left behind: %d pushes, %d members", n, q.size, len(q.members))
	}
	q.add(jobTo(member, device, "another conversation"))
	q.add(jobTo(member, uuid.New(), "conversation"))
	if n := q.replace(call); n != 0 || q.size != 2 {
		t.Fatalf("%d pushes of another topic or device replaced", n)
	}
}
