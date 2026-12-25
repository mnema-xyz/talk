package groupline

import (
	"container/heap"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"slices"
	"testing"
	"time"
)

// A small simulator: the real Line, and pages that keep the rules of
// doc/talk-lead.md, on a network with delays and a clock of its own. It has no
// encryption: a state is a list of its members, and a commit is its name.

const (
	pingEvery  = 5 * time.Second
	seatHeld   = 30 * time.Second // rule 10
	oldKeys    = 30 * time.Second // how long a page opens what was sent in the state before
	missingFor = 80 * time.Second // rule 8: a member of its tree that was not connected for this long silences a page
	askEvery   = 3 * time.Second  // rule 7
)

type event struct {
	at  time.Time
	seq int
	do  func()
}

type events []event

func (e events) Len() int { return len(e) }
func (e events) Less(i, j int) bool {
	return e[i].at.Before(e[j].at) || e[i].at.Equal(e[j].at) && e[i].seq < e[j].seq
}
func (e events) Swap(i, j int) { e[i], e[j] = e[j], e[i] }
func (e *events) Push(x any)   { *e = append(*e, x.(event)) }
func (e *events) Pop() any {
	old := *e
	x := old[len(old)-1]
	*e = old[:len(old)-1]
	return x
}

// treeState is a state of the group as its members see it. cannot says who is unable to follow the commit.
type treeState struct {
	id     string
	proof  Proof
	leaves map[string]PackageID
	cannot func(member string) bool
}

type sim struct {
	t      *testing.T
	r      *rand.Rand
	now    time.Time
	queue  events
	seq    int
	line   *Line // nil while the server is down
	runs   int
	links  map[Conn]*link
	pages  map[string]*simPage
	states map[string]*treeState
	users  map[string]string // user id -> name
	junk   map[PackageID]bool
	delay  func() time.Duration
	taken  int // commits
	voids  int // groups that ended
	// How often a page that came back had to take a new key: because its own clock said that it was away for too long,
	// because the others had gone on without it, and only because the server said so.
	renewed, behind, demanded int

	apartFor, longest time.Duration // see watch
}

type link struct {
	page         *simPage
	conn         Conn
	alive        bool
	cut          bool // dead, and neither side knows yet
	upAt, downAt time.Time
}

func newSim(t *testing.T, seed uint64) *sim {
	s := &sim{t: t, r: rand.New(rand.NewPCG(seed, 2)), now: time.Unix(1_800_000_000, 0), links: map[Conn]*link{},
		pages: map[string]*simPage{}, states: map[string]*treeState{}, users: map[string]string{}, junk: map[PackageID]bool{}}
	s.delay = s.between(3*time.Millisecond, 60*time.Millisecond)
	s.start()
	return s
}

func (s *sim) between(a, b time.Duration) func() time.Duration {
	return func() time.Duration { return a + time.Duration(s.r.Int64N(int64(b-a))) }
}

func (s *sim) after(d time.Duration, do func()) {
	s.seq++
	heap.Push(&s.queue, event{s.now.Add(max(d, 0)), s.seq, do})
}

func (s *sim) run(d time.Duration) {
	end := s.now.Add(d)
	for len(s.queue) > 0 && !s.queue[0].at.After(end) {
		e := heap.Pop(&s.queue).(event)
		s.now = e.at
		e.do()
	}
	s.now = end
}

// start is the start of a server: a new Line with a new run.
func (s *sim) start() {
	s.runs++
	line := New(Run(fmt.Appendf(nil, "run %012d", s.runs)))
	s.line = line
	var tick func()
	tick = func() {
		if s.line == line {
			s.send(line.Tick(s.now))
			s.after(500*time.Millisecond, tick)
		}
	}
	tick()
}

func (s *sim) restart(down time.Duration) {
	s.line = nil
	for _, name := range s.names() {
		if p := s.pages[name]; p.link != nil {
			p.drop()
			s.after(s.between(500*time.Millisecond, time.Second)()+[]time.Duration{0, 0, 1500 * time.Millisecond, 3 * time.Second}[s.r.IntN(4)], p.connect)
		}
	}
	s.after(down, s.start)
}

func (s *sim) names() []string {
	n := make([]string, 0, len(s.pages))
	for name := range s.pages {
		n = append(n, name)
	}
	slices.Sort(n)
	return n
}

// send delivers what the Line says, to each connection in order.
func (s *sim) send(out []Out) {
	for _, o := range out {
		if m, ok := o.Message.(Lead); ok && m.Number == 0 {
			s.voids++
		}
		for _, c := range o.To {
			k := s.links[c]
			k.downAt = later(k.downAt, s.now.Add(k.delay()))
			s.after(k.downAt.Sub(s.now), func() {
				if k.alive && !k.cut && k.page.link == k {
					k.page.receive(o.Message)
				}
			})
		}
	}
}

func later(last, at time.Time) time.Time {
	if !at.After(last) {
		return last.Add(time.Microsecond)
	}
	return at
}

// delay is the time one message takes. A page can have a shorter way than all others.
func (k *link) delay() time.Duration {
	if k.page.habits.near {
		return 2 * time.Millisecond
	}
	return k.page.sim.delay()
}

// up brings something from a page to the server.
func (k *link) up(do func(*Line)) {
	s, line := k.page.sim, k.page.sim.line
	k.upAt = later(k.upAt, s.now.Add(k.delay()))
	s.after(k.upAt.Sub(s.now), func() {
		if k.alive && !k.cut && s.line == line && line != nil {
			do(line)
		}
	})
}

func (k *link) message(kind string, m any) {
	s := k.page.sim
	body, err := json.Marshal(m)
	if err != nil {
		s.t.Fatal(err)
	}
	k.up(func(line *Line) {
		before := line.number
		out, err := line.Receive(s.now, k.conn, kind, body)
		if err != nil {
			s.t.Errorf("%s: %v", kind, err)
		}
		s.taken += int(line.number - before)
		s.send(out)
	})
}

// lost is the server noticing that a connection has ended.
func (s *sim) lost(k *link) {
	k.alive = false
	seat := (*seat)(nil)
	if s.line != nil {
		seat = s.line.seatAt(k.conn)
	}
	if seat == nil {
		return
	}
	line, last := s.line, seat.seen
	s.send(line.Lost(s.now, k.conn))
	s.after(last.Add(seatHeld).Sub(s.now), func() {
		if s.line == line && line.seatOf(seat.user) == seat && seat.conn == 0 {
			s.send(line.Gone(s.now, seat.user))
		}
	})
}

// open loads a page of a member, in place of an earlier one.
func (s *sim) open(name string, load time.Duration) *simPage {
	if p := s.pages[name]; p != nil {
		p.close()
	}
	p := &simPage{sim: s, name: name, work: map[string]time.Time{}}
	s.pages[name], s.users[user(name).String()] = p, name
	s.after(load, p.connect)
	return p
}

func (s *sim) leave(name string) {
	p := s.pages[name]
	delete(s.pages, name)
	p.closed = true
	if p.link != nil {
		p.link.alive, p.link, p.inbox = false, nil, nil
	}
	if s.line != nil {
		s.send(s.line.Gone(s.now, user(name)))
	}
}

// cut ends a link without a word. The page notices after 12 seconds, the server after 60.
func (s *sim) cut(name string) {
	k := s.pages[name].link
	k.cut = true
	s.after(12*time.Second, func() {
		if k.page.link == k {
			k.page.drop()
		}
	})
	s.after(time.Minute, func() { s.lost(k) })
}

// apart measures for how long at a stretch the members named do not all hear each other.
func (s *sim) apart(d time.Duration, members ...string) (longest time.Duration) {
	var now time.Duration
	const step = 50 * time.Millisecond
	for end := s.now.Add(d); s.now.Before(end); {
		s.run(step)
		if s.hear(members...) {
			now = 0
		} else {
			now += step
		}
		longest = max(longest, now)
	}
	return longest
}

func (s *sim) hear(members ...string) bool {
	for _, a := range members {
		for _, b := range members {
			if p, q := s.pages[a], s.pages[b]; p.seals() == nil || a != b && !q.opens(p.seals()) {
				return false
			}
		}
	}
	return true
}

// until measures how long it takes until something is so.
func (s *sim) until(limit time.Duration, so func() bool) time.Duration {
	start := s.now
	for !so() {
		if s.run(50 * time.Millisecond); s.now.Sub(start) > limit {
			s.t.Errorf("not within %v", limit)
			break
		}
	}
	return s.now.Sub(start)
}

// uses reports whether anybody sends in a state that has a leaf of that member.
func (s *sim) uses(member string) bool {
	for _, p := range s.pages {
		if st := p.seals(); st != nil {
			if _, in := st.leaves[member]; in {
				return true
			}
		}
	}
	return false
}

// settled opens a Talk and lets it come together.
func settled(t *testing.T, seed uint64, members ...string) *sim {
	t.Helper()
	s := newSim(t, seed)
	for i, m := range members {
		s.after(time.Duration(i)*50*time.Millisecond, func() { s.open(m, 0) })
	}
	s.run(20 * time.Second)
	if !s.hear(members...) {
		t.Fatal("the Talk did not come together")
	}
	return s
}

func manyMembers(n int) (m []string) {
	for i := range n {
		m = append(m, fmt.Sprintf("member %03d", i+1))
	}
	return m
}
