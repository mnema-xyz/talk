package push

import (
	"slices"
	"time"

	"github.com/google/uuid"
)

const (
	// answerWithin is how long a push may keep an ordinary sender waiting. A
	// push service answers within a few tenths of a second; a device whose
	// last push took longer is late.
	answerWithin = time.Second
	// lateSenders is how many pushes to late devices are sent at once. Each
	// may take the whole sendTimeout.
	lateSenders = 128
	// lateFor is how long a device that is sent nothing stays late.
	lateFor = time.Hour
)

// lane is a number of senders and how many of them are at work.
type lane struct {
	senders, sending int
}

func (q *sendQueue) lane(late bool) *lane {
	if late {
		return &q.late
	}
	return &q.ordinary
}

// hasSender reports whether the lane has a sender to spare for the member.
// q.mu is held.
func (q *sendQueue) hasSender(line *memberLine, late bool) bool {
	l, own := q.lane(late), 0
	for _, s := range line.busy {
		if s.late == late {
			own++
		}
	}
	return l.sending < l.senders && own < q.memberSenders
}

// device is what the queue knows about a device.
type device struct {
	member  uuid.UUID
	waiting int
	// late is when the device last kept a sender waiting; zero when it
	// answered since.
	late time.Time
}

// device is the entry of t, a new one when there is none. q.mu is held.
func (q *sendQueue) device(t target) *device {
	d := q.devices[t.id]
	if d == nil {
		d = &device{member: t.userID}
		q.devices[t.id] = d
	}
	return d
}

// forgetDevice drops an entry that says nothing. q.mu is held.
func (q *sendQueue) forgetDevice(id uuid.UUID) {
	if d := q.devices[id]; d != nil && d.waiting == 0 && d.late.IsZero() {
		delete(q.devices, id)
	}
}

func (q *sendQueue) isLate(id uuid.UUID) bool {
	d := q.devices[id]
	return d != nil && !d.late.IsZero()
}

// overdue notes that j got no answer in time and moves it to the late senders,
// which frees its ordinary one. It reports false when none of them is free.
func (q *sendQueue) overdue(j job) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	if j.slot.done {
		return true
	}
	q.device(j.target).late = time.Now()
	if j.slot.late {
		return true
	}
	if q.late.sending >= q.late.senders {
		return false
	}
	j.slot.late = true
	q.ordinary.sending--
	q.late.sending++
	q.signal()
	return true
}

// inTime notes that j's device got its answer in time.
func (q *sendQueue) inTime(j job) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if d := q.devices[j.target.id]; d != nil {
		d.late = time.Time{}
		q.forgetDevice(j.target.id)
	}
}

// sweepLate forgets the devices that were sent nothing for a while.
func (q *sendQueue) sweepLate(now time.Time) {
	q.mu.Lock()
	defer q.mu.Unlock()
	for id, d := range q.devices {
		if d.waiting == 0 && now.Sub(d.late) >= lateFor {
			delete(q.devices, id)
		}
	}
}

// over reports whether d gives up room before a device with that much waiting:
// a late device before one that answers, then the one with more waiting.
func (d *device) over(late bool, waiting int) bool {
	if isLate := !d.late.IsZero(); isLate != late {
		return isLate
	}
	return d.waiting > waiting
}

// fullest is the device that gives up room first. q.mu is held.
func (q *sendQueue) fullest() (most uuid.UUID) {
	late, waiting := false, 0
	for id, d := range q.devices {
		if d.waiting > 0 && d.over(late, waiting) {
			most, late, waiting = id, !d.late.IsZero(), d.waiting
		}
	}
	return most
}

// fullestOf is the one of the member's devices that gives up room first.
// q.mu is held.
func (q *sendQueue) fullestOf(line *memberLine) (most uuid.UUID) {
	late, waiting := false, 0
	for _, j := range line.jobs {
		if d := q.devices[j.target.id]; d.over(late, waiting) {
			most, late, waiting = j.target.id, !d.late.IsZero(), d.waiting
		}
	}
	return most
}

// givesWay reports whether one more push for the device newcomer is worth the
// oldest one of the device id. q.mu is held.
func (q *sendQueue) givesWay(id, newcomer uuid.UUID) bool {
	waiting := 1
	if d := q.devices[newcomer]; d != nil {
		waiting += d.waiting
	}
	return q.devices[id].over(q.isLate(newcomer), waiting)
}

// dropOldest drops the push that waits longest for the device. q.mu is held.
func (q *sendQueue) dropOldest(id uuid.UUID) {
	member := q.devices[id].member
	line := q.members[member]
	q.remove(member, line, slices.IndexFunc(line.jobs, func(j job) bool { return j.target.id == id }))
	q.forgetIdle(member, line)
}
