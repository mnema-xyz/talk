package push

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
)

func takeOne(t *testing.T, q *sendQueue) job {
	t.Helper()
	j, ok := q.take()
	if !ok {
		t.Fatal("nothing to send")
	}
	return j
}

func TestAnOverduePushFreesItsSender(t *testing.T) {
	q := newSendQueue(1, memberSenders)
	q.add(jobFor(uuid.New()))
	q.add(jobFor(uuid.New()))
	silent := takeOne(t, q)
	if _, ok := q.take(); ok {
		t.Fatal("two pushes are sent with one sender")
	}
	if !q.overdue(silent) {
		t.Fatal("no place among the late senders")
	}
	other := takeOne(t, q)
	q.done(silent)
	q.done(other)
	if q.ordinary.sending != 0 || q.late.sending != 0 || len(q.members) != 0 || len(q.devices) != 1 {
		t.Fatalf("left behind: %+v, %+v, %d members", q.ordinary, q.late, len(q.members))
	}
}

func TestALateDeviceWaitsForALateSenderOnly(t *testing.T) {
	q := newSendQueue(1, memberSenders)
	q.late.senders = 1
	member, late, good := uuid.New(), uuid.New(), uuid.New()
	q.add(jobTo(member, late, ""))
	first := takeOne(t, q)
	q.overdue(first)
	q.done(first)

	for _, device := range []uuid.UUID{good, late, late} {
		q.add(jobTo(member, device, ""))
	}
	a, b := takeOne(t, q), takeOne(t, q)
	if a.target.id != good || b.target.id != late {
		t.Fatal("the late device and the good one are in each other's way")
	}
	q.inTime(b)
	q.done(b)
	if _, ok := q.take(); ok {
		t.Fatal("a device that answers again is still sent to by a late sender")
	}
	q.done(a)
	if next := takeOne(t, q); next.target.id != late || next.slot.late {
		t.Fatal("a device that answers again does not get an ordinary sender")
	}
}

func TestADeviceIsLateUntilItAnswersOrIsSentNothingForAWhile(t *testing.T) {
	q := newSendQueue(1, memberSenders)
	j := jobFor(uuid.New())
	q.add(j)
	j = takeOne(t, q)
	q.overdue(j)
	q.sweepLate(time.Now())
	if !q.isLate(j.target.key()) {
		t.Fatal("forgotten at once")
	}
	q.sweepLate(time.Now().Add(lateFor + time.Minute))
	if q.isLate(j.target.key()) {
		t.Fatal("remembered forever")
	}
	q.done(j)
	if !q.overdue(j) || q.isLate(j.target.key()) {
		t.Fatal("a push that is done became overdue")
	}
}

// fill queues pushes until nothing more fits, each member's to one device.
func fill(q *sendQueue, device func(member uuid.UUID) uuid.UUID, each int) {
	for q.size < maxQueued {
		member := uuid.New()
		id := device(member)
		for range min(each, maxQueued-q.size) {
			q.add(jobTo(member, id, ""))
		}
	}
}

func TestAFullQueueMakesRoomAtTheLateDevices(t *testing.T) {
	q := newSendQueue(sendWorkers, memberSenders)
	late := func(member uuid.UUID) uuid.UUID {
		id := uuid.New()
		q.device(target{id: id, userID: member}).late = time.Now()
		return id
	}
	fill(q, late, 1)
	// Two for each: more waits for the device that answers than for a late one.
	member, good := uuid.New(), uuid.New()
	for range 2 {
		if q.add(jobTo(member, good, "")) {
			t.Fatal("no push reported as dropped")
		}
	}
	if q.size != maxQueued || len(q.members[member].jobs) != 2 {
		t.Fatalf("%d queued, %d of them for the device that answers", q.size, len(q.members[member].jobs))
	}
	if stranger := uuid.New(); q.add(jobTo(stranger, late(stranger), "")) || q.members[stranger] != nil {
		t.Fatal("one late device takes the room of another with no more waiting")
	}
}

func TestAFullQueueMakesRoomAtTheFullestDevice(t *testing.T) {
	q := newSendQueue(sendWorkers, memberSenders)
	fill(q, func(uuid.UUID) uuid.UUID { return uuid.New() }, memberQueued)
	quiet := uuid.New()
	if q.add(jobFor(quiet)) || q.size != maxQueued || len(q.members[quiet].jobs) != 1 {
		t.Fatalf("%d queued, want the quiet member's push in and another one out", q.size)
	}
}

// A thousand devices never answer, and nothing they are sent ever ends. The
// other device of each of their members gets every push.
func TestAThousandSilentDevicesTakeNoRoomFromTheOthers(t *testing.T) {
	const crowd, rounds = 1000, 10
	q := newSendQueue(sendWorkers, memberSenders)
	silent, members := map[uuid.UUID]bool{}, make([][2]target, crowd)
	for i := range members {
		member := uuid.New()
		members[i] = [2]target{{id: uuid.New(), userID: member}, {id: uuid.New(), userID: member}}
		silent[members[i][0].id] = true
	}
	for round := range rounds {
		for _, devices := range members {
			for _, to := range devices {
				q.add(job{target: to})
			}
		}
		got := 0
		for j, ok := q.take(); ok; j, ok = q.take() {
			switch {
			case !silent[j.target.id]:
				got++
				q.inTime(j)
				q.done(j)
			case !q.overdue(j): // cut short
				q.addLater(j, 0)
				q.done(j)
			}
		}
		if got != crowd {
			t.Fatalf("message %d reached %d of %d devices that answer", round+1, got, crowd)
		}
	}
	if q.size > maxQueued+crowd {
		t.Errorf("%d pushes wait", q.size)
	}
}

// A browser that signs in to another account takes its subscription, and the
// subscription's id, along. Pushes to both members may wait at that moment.
func TestALateDeviceThatMovedToAnotherAccountGivesUpItsRoom(t *testing.T) {
	device, before, after := uuid.New(), uuid.New(), uuid.New()
	moved := func() *sendQueue {
		q := newSendQueue(sendWorkers, memberSenders)
		q.add(jobTo(before, device, ""))
		j := takeOne(t, q)
		q.overdue(j)
		q.done(j)
		return q
	}
	t.Run("the member's share is used up", func(t *testing.T) {
		q := moved()
		for range memberQueued + 1 {
			q.add(jobTo(after, device, ""))
		}
		if got := len(q.members[after].jobs); got != memberQueued {
			t.Fatalf("%d pushes wait, want %d", got, memberQueued)
		}
	})
	t.Run("the queue is full", func(t *testing.T) {
		q := moved()
		q.add(jobTo(before, device, ""))
		for range memberQueued {
			q.add(jobTo(after, device, ""))
		}
		fill(q, func(uuid.UUID) uuid.UUID { return uuid.New() }, 1)
		for range memberQueued + 2 {
			q.add(jobFor(uuid.New()))
		}
		if q.size != maxQueued {
			t.Fatalf("%d pushes wait, want %d", q.size, maxQueued)
		}
	})
}

// silentService answers nobody. The function sends one push to a device of it.
func silentService(t *testing.T) (*Service, func()) {
	t.Helper()
	service := newPushService(t, http.StatusCreated)
	s := &Service{Sender: &Sender{Keys: testKeys(t), Subject: "mailto:ops@example.com", HTTP: service.Client()}}
	s.init()
	to := targetFor(service, newBrowser(t))
	to.id, to.userID, to.endpoint = uuid.New(), uuid.New(), service.URL+"/slow/device"
	return s, func() {
		s.queue([]target{to}, []byte("x"), Options{TTL: time.Minute, Topic: "conversation", Timeout: sendTimeout})
		j := takeOne(t, s.jobs)
		defer s.jobs.done(j)
		s.deliver(context.Background(), s.jobs, j)
	}
}

// With every late sender taken, too, a silent device still keeps an ordinary
// one for no longer than answerWithin, and its push is not lost.
func TestAPushWithNoLateSenderFreeIsSentAgainLater(t *testing.T) {
	s, deliver := silentService(t)
	s.jobs.late.sending = s.jobs.late.senders
	start := time.Now()
	deliver()
	if took := time.Since(start); took < answerWithin || took > sendTimeout/2 {
		t.Errorf("the sender was kept for %s, want about %s", took, answerWithin)
	}
	if s.jobs.size != 1 {
		t.Fatalf("%d pushes wait, want the one that was cut short", s.jobs.size)
	}
	if _, ok := s.jobs.take(); ok {
		t.Fatal("it goes to an ordinary sender again")
	}
	s.jobs.late.sending = 0
	if j := takeOne(t, s.jobs); !j.slot.late {
		t.Fatal("it does not go to a late sender")
	}
}

// A message on its way when a call goes out would hide the call if it were
// sent once more afterwards.
func TestAPushThatBecameOutdatedOnItsWayIsNotSentAgain(t *testing.T) {
	q := newSendQueue(sendWorkers, memberSenders)
	member, device := uuid.New(), uuid.New()
	for i, topic := range []string{"conversation", "another"} {
		q.add(jobTo(member, device, "conversation"))
		j := takeOne(t, q)
		q.replace(jobTo(member, device, topic))
		if got, want := q.addLater(j, 0), i == 1; got != want {
			t.Errorf("replaced by %q: sent again %v, want %v", topic, got, want)
		}
		q.done(j)
	}
}
