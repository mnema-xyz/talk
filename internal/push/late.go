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

// deviceKey is a device of one member. A browser that signs in to another
// account keeps its id, and pushes to both members may wait at that moment.
type deviceKey struct {
	member, id uuid.UUID
}

func (t target) key() deviceKey { return deviceKey{t.userID, t.id} }

// device is what the queue knows about a device.
type device struct {
	waiting int
	// late is when the device last kept a sender waiting; zero when it
	// answered since.
	late time.Time
}

// device is the entry of t, a new one when there is none. q.mu is held.
func (q *sendQueue) device(t target) *device {
	d := q.devices[t.key()]
	if d == nil {
		d = &device{}
		q.devices[t.key()] = d
	}
	return d
}

// forgetDevice drops an entry that says nothing. q.mu is held.
func (q *sendQueue) forgetDevice(k deviceKey) {
	if d := q.devices[k]; d != nil && d.waiting == 0 && d.late.IsZero() {
		delete(q.devices, k)
	}
}

func (q *sendQueue) isLate(k deviceKey) bool {
	d := q.devices[k]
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
	if d := q.devices[j.target.key()]; d != nil {
		d.late = time.Time{}
		q.forgetDevice(j.target.key())
	}
}

// sweepLate forgets the devices that were sent nothing for a while.
func (q *sendQueue) sweepLate(now time.Time) {
	q.mu.Lock()
	defer q.mu.Unlock()
	for k, d := range q.devices {
		if d.waiting == 0 && now.Sub(d.late) >= lateFor {
			delete(q.devices, k)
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
func (q *sendQueue) fullest() (most deviceKey) {
	late, waiting := false, 0
	for k, d := range q.devices {
		if d.waiting > 0 && d.over(late, waiting) {
			most, late, waiting = k, !d.late.IsZero(), d.waiting
		}
	}
	return most
}

// fullestOf is the one of the member's devices that gives up room first.
// q.mu is held.
func (q *sendQueue) fullestOf(line *memberLine) (most deviceKey) {
	late, waiting := false, 0
	for _, j := range line.jobs {
		if d := q.devices[j.target.key()]; d.over(late, waiting) {
			most, late, waiting = j.target.key(), !d.late.IsZero(), d.waiting
		}
	}
	return most
}

// givesWay reports whether one more push for the device newcomer is worth the
// oldest one of the device k. q.mu is held.
func (q *sendQueue) givesWay(k, newcomer deviceKey) bool {
	waiting := 1
	if d := q.devices[newcomer]; d != nil {
		waiting += d.waiting
	}
	return q.devices[k].over(q.isLate(newcomer), waiting)
}

// dropOldest drops the push that waits longest for the device. q.mu is held.
func (q *sendQueue) dropOldest(k deviceKey) {
	line := q.members[k.member]
	q.remove(k.member, line, slices.IndexFunc(line.jobs, func(j job) bool { return j.target.id == k.id }))
	q.forgetIdle(k.member, line)
}
