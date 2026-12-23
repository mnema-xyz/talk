package push

import (
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v3/internal/safego"
)

const (
	// maxQueued bounds the pushes that wait for a sender.
	maxQueued = 1024
	// memberQueued is one member's share of the queue: six notices to ten
	// devices.
	memberQueued = 64
	// sendWorkers and memberSenders are how many pushes are sent at once, for
	// everybody and for one member. A second sender keeps a member's other
	// devices going while one is slow.
	sendWorkers   = 8
	memberSenders = 2
	// callWorkers and callMemberSenders are the same for calls: one for each
	// device a member may have, so a call that rings waits for nothing. The
	// total covers two calls to a full conversation whose devices are all
	// silent.
	callWorkers       = 256
	callMemberSenders = MaxDevices
)

// sendQueue hands out the pushes to send, member by member in turn: a member
// whose devices answer slowly delays their own pushes, not everybody else's.
// A device gets one push at a time, so one that does not answer never holds
// all of its member's senders. It is safe for concurrent use.
type sendQueue struct {
	senders, memberSenders int

	mu      sync.Mutex
	members map[uuid.UUID]*memberLine
	turn    []uuid.UUID // the members with waiting jobs, the next one first
	size    int         // jobs waiting, retries that are not due yet included
	sending int         // jobs being sent
	// ready holds a token while a job may be free to take; whoever takes one
	// passes the token on.
	ready chan struct{}
}

// memberLine is what one member has in the queue.
type memberLine struct {
	jobs []job // waiting, retries that are not due yet included
	// busy are the devices a push is being sent to.
	busy []uuid.UUID
}

func newSendQueue(senders, memberSenders int) *sendQueue {
	return &sendQueue{
		senders: senders, memberSenders: memberSenders,
		members: map[uuid.UUID]*memberLine{}, ready: make(chan struct{}, 1),
	}
}

// add queues j. It reports false when a push was dropped for want of room: j
// when the queue is full, and the oldest one of the member's device with the
// most waiting when the member's share is.
func (q *sendQueue) add(j job) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.size >= maxQueued {
		return false
	}
	line := q.line(j.target.userID)
	full := len(line.jobs) >= memberQueued
	if full {
		q.remove(j.target.userID, line, line.oldestOfTheFullest())
	}
	q.append(line, j)
	return !full
}

// addLater queues j to be sent after wait. It is taken even when the queue is
// full: it was accepted before.
func (q *sendQueue) addLater(j job, wait time.Duration) {
	q.mu.Lock()
	defer q.mu.Unlock()
	j.due = time.Now().Add(wait)
	q.append(q.line(j.target.userID), j)
	safego.AfterFunc("push_retry", wait, safego.Crash, func() {
		q.mu.Lock()
		defer q.mu.Unlock()
		q.signal()
	})
}

// replace drops what waits for j's device under j's topic, and reports how
// many pushes that were: j makes them outdated.
func (q *sendQueue) replace(j job) (dropped int) {
	q.mu.Lock()
	defer q.mu.Unlock()
	line := q.members[j.target.userID]
	if line == nil {
		return 0
	}
	for i := len(line.jobs) - 1; i >= 0; i-- {
		if old := line.jobs[i]; old.target.id == j.target.id && old.opts.Topic == j.opts.Topic {
			q.remove(j.target.userID, line, i)
			dropped++
		}
	}
	q.forgetIdle(j.target.userID, line)
	return dropped
}

// take returns the next job that is due, whose device is free and whose
// member has a sender to spare. The caller reports done when it is finished
// with it.
func (q *sendQueue) take() (job, bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.sending >= q.senders {
		return job{}, false
	}
	now := time.Now()
	for _, id := range q.turn {
		line := q.members[id]
		i := line.next(now)
		if i < 0 || len(line.busy) >= q.memberSenders {
			continue
		}
		j := line.jobs[i]
		q.remove(id, line, i)
		if len(line.jobs) > 0 { // to the end of the turn
			q.turn = append(slices.DeleteFunc(q.turn, func(m uuid.UUID) bool { return m == id }), id)
		}
		line.busy = append(line.busy, j.target.id)
		q.sending++
		q.signal()
		return j, true
	}
	return job{}, false
}

// done frees the sender that worked on j, and j's device.
func (q *sendQueue) done(j job) {
	q.mu.Lock()
	defer q.mu.Unlock()
	line := q.members[j.target.userID]
	q.sending--
	line.busy = slices.DeleteFunc(line.busy, func(id uuid.UUID) bool { return id == j.target.id })
	q.forgetIdle(j.target.userID, line)
	q.signal()
}

// next is the index of the first job that is due and whose device is free, or -1.
func (l *memberLine) next(now time.Time) int {
	return slices.IndexFunc(l.jobs, func(j job) bool {
		return !j.due.After(now) && !slices.Contains(l.busy, j.target.id)
	})
}

// oldestOfTheFullest is the index of the oldest job of the device with the
// most waiting, so a device that does not answer never takes another's room.
func (l *memberLine) oldestOfTheFullest() int {
	waiting := map[uuid.UUID]int{}
	var fullest uuid.UUID
	for _, j := range l.jobs {
		waiting[j.target.id]++
		if waiting[j.target.id] > waiting[fullest] {
			fullest = j.target.id
		}
	}
	return slices.IndexFunc(l.jobs, func(j job) bool { return j.target.id == fullest })
}

// line is the member's line, a new one when they have none. q.mu is held.
func (q *sendQueue) line(member uuid.UUID) *memberLine {
	line := q.members[member]
	if line == nil {
		line = &memberLine{}
		q.members[member] = line
	}
	return line
}

// append puts j at the end of its member's line. q.mu is held.
func (q *sendQueue) append(line *memberLine, j job) {
	line.jobs = append(line.jobs, j)
	q.size++
	if len(line.jobs) == 1 {
		q.turn = append(q.turn, j.target.userID)
	}
	q.signal()
}

// remove takes job i out of the member's line. q.mu is held.
func (q *sendQueue) remove(member uuid.UUID, line *memberLine, i int) {
	line.jobs = slices.Delete(line.jobs, i, i+1)
	q.size--
	if len(line.jobs) == 0 {
		q.turn = slices.DeleteFunc(q.turn, func(m uuid.UUID) bool { return m == member })
	}
}

// forgetIdle drops the line of a member with nothing left. q.mu is held.
func (q *sendQueue) forgetIdle(member uuid.UUID, line *memberLine) {
	if len(line.busy) == 0 && len(line.jobs) == 0 {
		delete(q.members, member)
	}
}

// signal wakes whoever takes the jobs. q.mu is held.
func (q *sendQueue) signal() {
	select {
	case q.ready <- struct{}{}:
	default:
	}
}
