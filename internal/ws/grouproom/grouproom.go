// Package grouproom holds the media group of every Talk (doc/talk-lead.md). It
// is what groupline leaves to its caller: the lock of each Talk, the time, and
// sending what the line answers, numbered and in order.
//
// Who has a seat is decided by the hub. Its answer can be old by the time a
// call has the Talk's lock, so Enter and Gone ask once more while they hold it.
// Therefore nobody may call this package while holding a lock the hub needs to
// answer that.
package grouproom

import (
	"crypto/rand"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/metrics"
	"github.com/mnema-xyz/talk/v4/internal/safego"
	"github.com/mnema-xyz/talk/v4/internal/ws/groupline"
)

// tickEvery is how often a Talk looks for what only time brings about.
const tickEvery = 500 * time.Millisecond

// Conn is a member's connection.
type Conn interface {
	// Deliver hands over a message, which says ev, and never blocks. A connection that cannot
	// take one is closed and gets nothing more: none is ever skipped.
	Deliver(ev events.Event, message []byte)
	// Close ends the connection. It must not block.
	Close()
}

// Rooms are the media groups of all Talks. The zero value is ready.
type Rooms struct {
	last   atomic.Uint64 // the last groupline.Conn given out
	mu     sync.Mutex
	rooms  map[uuid.UUID]*room
	closed bool
}

type room struct {
	busy int // calls that have or wait for the lock; guarded by Rooms.mu
	done chan struct{}

	mu      sync.Mutex
	line    *groupline.Line
	givenUp uint64 // of line.GivenUp, what is counted already
	members map[groupline.Conn]*member
}

type member struct {
	user uuid.UUID
	conn Conn
	n    uint64 // of the last message
}

// Enter seats a page whose member has just taken a seat in the Talk, and tells
// it the room. The result names the page in all later calls; it is 0 when
// seated says that the page has lost the seat again.
func (r *Rooms) Enter(talk, user uuid.UUID, conn Conn, m groupline.Enter, seated func() bool) (id groupline.Conn) {
	r.with(talk, true, func(t *room) {
		if !seated() {
			return
		}
		id = groupline.Conn(r.last.Add(1))
		t.forget(user)
		t.members[id] = &member{user: user, conn: conn}
		t.send(talk, t.line.Enter(time.Now(), id, user, m))
	})
	return id
}

// Receive handles a message of a page. The error is for one that no honest page
// sends.
func (r *Rooms) Receive(talk uuid.UUID, id groupline.Conn, kind string, body []byte) (err error) {
	r.with(talk, false, func(t *room) {
		var out []groupline.Out
		out, err = t.line.Receive(time.Now(), id, kind, body)
		if kind == groupline.KindComplain && len(out) > 0 {
			metrics.TalkKeyTroubles.With("complaint").Inc()
		}
		t.send(talk, out)
	})
	return err
}

// Seen notes that a page sent anything at all.
func (r *Rooms) Seen(talk uuid.UUID, id groupline.Conn) {
	r.with(talk, false, func(t *room) { t.line.Seen(time.Now(), id) })
}

// Lost holds the seat of a page whose connection dropped.
func (r *Rooms) Lost(talk uuid.UUID, id groupline.Conn) {
	r.with(talk, false, func(t *room) {
		delete(t.members, id)
		t.send(talk, t.line.Lost(time.Now(), id))
	})
}

// Gone ends the seat of a member who has none in the Talk any more, unless
// seated says that they have taken one again.
func (r *Rooms) Gone(talk, user uuid.UUID, seated func() bool) {
	r.with(talk, false, func(t *room) {
		if seated() {
			return
		}
		t.forget(user)
		t.send(talk, t.line.Gone(time.Now(), user))
	})
}

// Close ends all rooms. Later calls do nothing.
func (r *Rooms) Close() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.closed = true
	for _, t := range r.rooms {
		close(t.done)
	}
	r.rooms = nil
}

// deafFor is how long a member can be without a key before it counts as a
// trouble: everything the rules wait for is over by then.
const deafFor = 30 * time.Second

// WithoutKey counts the connected members of all Talks who have had no key for
// a while.
func (r *Rooms) WithoutKey() (n int) {
	r.mu.Lock()
	talks := slices.Collect(maps.Keys(r.rooms))
	r.mu.Unlock()
	for _, talk := range talks {
		r.with(talk, false, func(t *room) { n += t.line.WithoutKey(time.Now(), deafFor) })
	}
	return n
}

// Len is how many Talks have a room.
func (r *Rooms) Len() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.rooms)
}

// with runs f under the lock of the Talk's room. It opens one if open says so,
// and drops it when the last seat is gone.
func (r *Rooms) with(talk uuid.UUID, open bool, f func(*room)) {
	t := r.take(talk, open)
	if t == nil {
		return
	}
	defer r.release(talk, t)
	t.mu.Lock()
	defer t.mu.Unlock()
	// What a panic leaves of the line is worth nothing. The members of this
	// Talk come back as after a restart; all others notice nothing.
	safego.Run("ws_group", t.startOver, func() { f(t) })
}

func (r *Rooms) take(talk uuid.UUID, open bool) *room {
	r.mu.Lock()
	defer r.mu.Unlock()
	t := r.rooms[talk]
	if t == nil && open && !r.closed {
		t = &room{done: make(chan struct{}), line: newLine(), members: map[groupline.Conn]*member{}}
		if r.rooms == nil {
			r.rooms = map[uuid.UUID]*room{}
		}
		r.rooms[talk] = t
		safego.Go("ws_group_tick", safego.Crash, func() { r.tick(talk, t.done) })
	}
	if t != nil {
		t.busy++
	}
	return t
}

func (r *Rooms) release(talk uuid.UUID, t *room) {
	r.mu.Lock()
	defer r.mu.Unlock()
	t.busy--
	if t.busy == 0 && t.line.Empty() && r.rooms[talk] == t {
		close(t.done)
		delete(r.rooms, talk)
	}
}

func (r *Rooms) tick(talk uuid.UUID, done <-chan struct{}) {
	every := time.NewTicker(tickEvery)
	defer every.Stop()
	for {
		select {
		case <-done:
			return
		case <-every.C:
			r.with(talk, false, func(t *room) { t.send(talk, t.line.Tick(time.Now())) })
		}
	}
}

func newLine() *groupline.Line {
	var run groupline.Run
	_, _ = rand.Read(run[:]) // never fails (crypto/rand)
	return groupline.New(run)
}

func (t *room) startOver() {
	for _, m := range t.members {
		m.conn.Close()
	}
	t.line, t.givenUp, t.members = newLine(), 0, map[groupline.Conn]*member{}
}

func (t *room) forget(user uuid.UUID) {
	maps.DeleteFunc(t.members, func(_ groupline.Conn, m *member) bool { return m.user == user })
}

// send delivers a batch under the Talk's lock, so everybody gets all messages
// in the order of the line. The body is written once for all: a commit goes to
// up to 150 pages, and only the number differs.
func (t *room) send(talk uuid.UUID, out []groupline.Out) {
	t.count(out)
	for _, o := range out {
		body, err := json.Marshal(o.Message)
		if err != nil {
			panic(err) // no message has anything JSON cannot hold
		}
		head := fmt.Sprintf(`{"type":%q,"payload":{"channel_id":%q,"n":`, o.Message.EventName(), talk)
		for _, id := range o.To {
			m := t.members[id]
			m.n++
			m.conn.Deliver(o.Message, fmt.Appendf(nil, `%s%d,"body":%s}}`, head, m.n, body))
		}
	}
}

// count notes for the operator what a batch says. Nothing of it names a member
// or a Talk.
func (t *room) count(out []groupline.Out) {
	taken := false // one at most, told in up to three ways
	for _, o := range out {
		switch m := o.Message.(type) {
		case groupline.Refused:
			metrics.TalkKeyChanges.With(string(m.Reason)).Inc()
		case groupline.Taken:
			taken = true
		case groupline.Later:
			if m.WaitMS == 0 {
				metrics.TalkKeyTroubles.With("package_unused").Inc()
			} else {
				metrics.TalkKeyTroubles.With("asked_too_often").Inc()
			}
		}
	}
	if taken {
		metrics.TalkKeyChanges.With("taken").Inc()
	}
	if n := t.line.GivenUp - t.givenUp; n > 0 {
		metrics.TalkKeyTroubles.With("given_up").Add(n)
		t.givenUp = t.line.GivenUp
	}
}
