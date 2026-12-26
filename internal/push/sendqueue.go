package push

import (
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/safego"
)

const (
	// maxQueued bounds the pushes that wait for a sender: what falls due for a
	// thousand devices until the silent ones among them are known.
	maxQueued = 4096
	// memberQueued is one member's share of the queue: six notices to ten
	// devices.
	memberQueued = 64
	// sendWorkers and memberSenders are how many pushes are sent at once, for
	// everybody and for one member. A second sender keeps a member's other
	// devices going while one is slow.
	sendWorkers   = 32
	memberSenders = 2
	// callWorkers and callMemberSenders are the same for calls: one for each
	// device a member may have, so a call that rings waits for nothing. The
	// total covers two calls to a full conversation whose devices are all
	// silent.
	callWorkers       = 256
	callMemberSenders = MaxDevices
)

// sendQueue hands out the pushes to send, member by member in turn. A device
// gets one push at a time. One that did not answer its last push in time is
// late: it has senders apart from the others' and gives up its room first, so
// however many devices are silent, those that answer keep theirs (late.go).
// It is safe for concurrent use.
type sendQueue struct {
	memberSenders int // for one member, in each lane

	mu       sync.Mutex
	members  map[uuid.UUID]*memberLine
	turn     []uuid.UUID // the members with waiting jobs, the next one first
	size     int         // jobs waiting, retries that are not due yet included
	ordinary lane
	late     lane
	// devices are those with waiting jobs and the late ones.
	devices map[deviceKey]*device
	// ready holds a token while a job may be free to take; whoever takes one
	// passes the token on.
	ready chan struct{}
}

// memberLine is what one member has in the queue.
type memberLine struct {
	jobs []job // waiting, retries that are not due yet included
	busy []*slot
}

// slot is a push being sent.
type slot struct {
	device uuid.UUID
	topic  string
	late   bool // it counts among the late ones
	// outdated is set when a newer push took its place: it is not tried again.
	outdated bool
	done     bool
}

func newSendQueue(senders, memberSenders int) *sendQueue {
	return &sendQueue{
		memberSenders: memberSenders, ordinary: lane{senders: senders}, late: lane{senders: lateSenders},
		members: map[uuid.UUID]*memberLine{}, devices: map[deviceKey]*device{}, ready: make(chan struct{}, 1),
	}
}

// add queues j. It reports false when a push was dropped for want of room: the
// oldest one of the fullest device, of the member when their share is used up
// and of everybody when the queue is full. It is j itself when no other device
// is fuller than j's.
func (q *sendQueue) add(j job) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	member := j.target.userID
	line := q.line(member)
	switch {
	case len(line.jobs) >= memberQueued:
		q.dropOldest(q.fullestOf(line))
	case q.size >= maxQueued:
		fullest := q.fullest()
		if !q.givesWay(fullest, j.target.key()) {
			q.forgetIdle(member, line)
			return false
		}
		q.dropOldest(fullest)
	default:
		q.append(line, j)
		return true
	}
	q.append(q.line(member), j)
	return false
}

// addIfRoom queues j, a push that can be tried again later, only into a queue
// and a member's share that are less than half full. It never drops a push,
// and it leaves the other half to those that add queues. It reports false when
// there is no room.
func (q *sendQueue) addIfRoom(j job) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	line := q.members[j.target.userID]
	if q.size >= maxQueued/2 || (line != nil && len(line.jobs) >= memberQueued/2) {
		return false
	}
	q.append(q.line(j.target.userID), j)
	return true
}

// hasRoomFor reports whether addIfRoom can take count jobs for member now.
func (q *sendQueue) hasRoomFor(member uuid.UUID, count int) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	line := q.members[member]
	have := 0
	if line != nil {
		have = len(line.jobs)
	}
	return q.size+count <= maxQueued/2 && have+count <= memberQueued/2
}

// addLater queues j, which was being sent, again after wait. It is taken even
// when the queue is full: it was accepted before. It reports false when a
// newer push made j outdated meanwhile.
func (q *sendQueue) addLater(j job, wait time.Duration) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	if j.slot != nil && j.slot.outdated {
		return false
	}
	j.due = time.Now().Add(wait)
	q.append(q.line(j.target.userID), j)
	safego.AfterFunc("push_retry", wait, safego.Crash, func() {
		q.mu.Lock()
		defer q.mu.Unlock()
		q.signal()
	})
	return true
}

// replace drops what waits for j's device under j's topic, and reports how
// many pushes that were: j makes them outdated. One that is being sent right
// now is not tried again.
func (q *sendQueue) replace(j job) (dropped int) {
	q.mu.Lock()
	defer q.mu.Unlock()
	line := q.members[j.target.userID]
	if line == nil {
		return 0
	}
	for _, s := range line.busy {
		s.outdated = s.outdated || s.device == j.target.id && s.topic == j.opts.Topic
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
	now := time.Now()
	for _, id := range q.turn {
		line := q.members[id]
		i := q.next(line, now)
		if i < 0 {
			continue
		}
		j := line.jobs[i]
		q.remove(id, line, i)
		if len(line.jobs) > 0 { // to the end of the turn
			q.turn = append(slices.DeleteFunc(q.turn, func(m uuid.UUID) bool { return m == id }), id)
		}
		j.slot = &slot{device: j.target.id, topic: j.opts.Topic, late: q.isLate(j.target.key())}
		line.busy = append(line.busy, j.slot)
		q.lane(j.slot.late).sending++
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
	q.lane(j.slot.late).sending--
	j.slot.done = true
	line.busy = slices.DeleteFunc(line.busy, func(s *slot) bool { return s == j.slot })
	q.forgetIdle(j.target.userID, line)
	q.signal()
}

// next is the index of the member's first job that is due, whose device is
// free and whose lane has a sender for the member, or -1. q.mu is held.
func (q *sendQueue) next(line *memberLine, now time.Time) int {
	ordinary, late := q.hasSender(line, false), q.hasSender(line, true)
	if !ordinary && !late {
		return -1
	}
	return slices.IndexFunc(line.jobs, func(j job) bool {
		if j.due.After(now) || slices.ContainsFunc(line.busy, func(s *slot) bool { return s.device == j.target.id }) {
			return false
		}
		if q.isLate(j.target.key()) {
			return late
		}
		return ordinary
	})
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
	q.device(j.target).waiting++
	q.size++
	if len(line.jobs) == 1 {
		q.turn = append(q.turn, j.target.userID)
	}
	q.signal()
}

// remove takes job i out of the member's line. q.mu is held.
func (q *sendQueue) remove(member uuid.UUID, line *memberLine, i int) {
	k := line.jobs[i].target.key()
	line.jobs = slices.Delete(line.jobs, i, i+1)
	q.devices[k].waiting--
	q.forgetDevice(k)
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
