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
	// memberSenders is how many senders may work for one member at once. A
	// second one keeps a member's other devices going while one is slow.
	memberSenders = 2
)

// sendQueue hands the pushes to the senders, member by member in turn: a
// member whose devices answer slowly delays their own pushes, not everybody
// else's. It is safe for concurrent use.
type sendQueue struct {
	mu      sync.Mutex
	members map[uuid.UUID]*memberLine
	turn    []uuid.UUID // the members with waiting jobs, the next one first
	size    int         // jobs waiting, retries that are not due yet included
	// ready holds a token while a job may be free to take; a sender that takes
	// one passes the token on.
	ready chan struct{}
}

// memberLine is what one member has in the queue.
type memberLine struct {
	jobs    []job
	held    int // jobs waiting, retries that are not due yet included
	sending int // jobs a sender is working on
}

func newSendQueue() *sendQueue {
	return &sendQueue{members: map[uuid.UUID]*memberLine{}, ready: make(chan struct{}, 1)}
}

// add queues j. It reports false when the queue or the member's share of it
// is full.
func (q *sendQueue) add(j job) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.size >= maxQueued {
		return false
	}
	line := q.line(j.target.userID)
	if line.held >= memberQueued {
		return false
	}
	q.size++
	line.held++
	q.append(line, j)
	return true
}

// addLater queues j after wait. It keeps its place in the member's share
// meanwhile, and is taken even when that is full: it was accepted before.
func (q *sendQueue) addLater(j job, wait time.Duration) {
	q.mu.Lock()
	defer q.mu.Unlock()
	line := q.line(j.target.userID)
	q.size++
	line.held++
	safego.AfterFunc("push_retry", wait, safego.Crash, func() {
		q.mu.Lock()
		defer q.mu.Unlock()
		q.append(line, j)
	})
}

// take returns the next job whose member has a sender to spare. The caller
// reports done when it is finished with it.
func (q *sendQueue) take() (job, bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	for i, id := range q.turn {
		line := q.members[id]
		if line.sending >= memberSenders {
			continue
		}
		j := line.jobs[0]
		line.jobs = line.jobs[1:]
		line.held--
		line.sending++
		q.size--
		q.turn = slices.Delete(q.turn, i, i+1)
		if len(line.jobs) > 0 {
			q.turn = append(q.turn, id)
		}
		q.signal()
		return j, true
	}
	return job{}, false
}

// done frees the sender that worked on a job of the member.
func (q *sendQueue) done(member uuid.UUID) {
	q.mu.Lock()
	defer q.mu.Unlock()
	line := q.members[member]
	line.sending--
	if line.sending == 0 && line.held == 0 {
		delete(q.members, member)
	}
	q.signal()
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
	if len(line.jobs) == 1 {
		q.turn = append(q.turn, j.target.userID)
	}
	q.signal()
}

// signal wakes one sender. q.mu is held.
func (q *sendQueue) signal() {
	select {
	case q.ready <- struct{}{}:
	default:
	}
}
