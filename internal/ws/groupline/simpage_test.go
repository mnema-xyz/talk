package groupline

import (
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
)

// simPage is one tab that keeps the rules. How it breaks them, if it is to, is
// in habits.
type simPage struct {
	sim    *sim
	name   string
	link   *link
	closed bool
	frozen time.Time // until then nothing runs
	inbox  []Message // of the link it has now

	view   view // what the server told
	run    Run
	told   bool // since the last connect
	state  *treeState
	number uint64
	old    []oldState
	pkg    []byte
	asked  bool
	next   time.Time  // no question before
	pend   *treeState // where its commit leads that is on its way
	work   map[string]time.Time
	turn   time.Time
	since  time.Time // the last connect
	pinged time.Time // when it sent the last ping that was answered
	away   time.Duration

	habits habits
}

type habits struct {
	act   func(p *simPage) bool // instead of what it should do; false: do that all the same
	shape func(p *simPage, st *treeState)
	junk  bool   // nobody can let its packages in
	flaps bool   // goes on with its key however long it was away
	near  bool   // its messages take no time
	guest string // the link over which it came
}

type oldState struct {
	st    *treeState
	until time.Time
}

func (p *simPage) online() bool {
	return p.link != nil && p.told && p.state != nil && p.number == p.view.place.Number
}
func (p *simPage) leads() bool {
	return p.view.place.Lead != nil && *p.view.place.Lead == user(p.name)
}
func (p *simPage) asleep() bool { return p.sim.now.Before(p.frozen) }

// seals is the state it sends in, or nil when it must not.
func (p *simPage) seals() *treeState {
	if p.closed || !p.online() {
		return nil
	}
	return p.state
}

func (p *simPage) opens(st *treeState) bool {
	return p.state == st || slices.ContainsFunc(p.old, func(o oldState) bool { return o.st == st && o.until.After(p.sim.now) })
}

func (p *simPage) connect() {
	s := p.sim
	if p.closed || p.link != nil {
		return
	}
	if s.line == nil || p.asleep() {
		s.after(s.between(500*time.Millisecond, 1500*time.Millisecond)(), p.connect)
		return
	}
	if p.state != nil && p.away+s.now.Sub(p.pinged) > AwayFor && !p.habits.flaps {
		s.renewed++
		p.drops()
		p.old = nil
	}
	conn := Conn(len(s.links) + 1)
	k := &link{page: p, conn: conn, alive: true}
	s.links[conn], p.link, p.since = k, k, s.now
	m := Enter{Package: p.newPackage()}
	if p.state != nil {
		m.State = &Claim{Run: p.run, Number: p.number, Proof: p.state.proof}
	}
	if p.habits.guest != "" {
		m.Link = user(p.habits.guest)
	}
	k.up(func(line *Line) { s.send(line.Enter(s.now, conn, user(p.name), m)) })
	p.ping(k)
}

func (p *simPage) ping(k *link) {
	p.sim.after(pingEvery, func() {
		if !k.alive || p.link != k {
			return
		}
		if !p.asleep() {
			sent := p.sim.now
			k.up(func(line *Line) {
				line.Seen(p.sim.now, k.conn)
				p.sim.after(k.delay(), func() {
					if p.link == k && !k.cut {
						p.pinged = sent
					}
				})
			})
		}
		p.ping(k)
	})
}

// drop is the page noticing that its connection has ended.
func (p *simPage) drop() {
	k := p.link
	p.link, p.told, p.inbox = nil, false, nil
	if !k.cut {
		p.sim.lost(k)
	}
}

func (p *simPage) close() {
	p.closed = true
	if p.link != nil {
		p.drop()
	}
}

func (p *simPage) gap(d time.Duration) {
	p.drop()
	p.sim.after(d, p.connect)
}

func (p *simPage) freeze(d time.Duration) {
	p.frozen = p.sim.now.Add(d)
	p.sim.after(d, func() {
		box := p.inbox
		p.inbox = nil
		for _, m := range box {
			p.receive(m)
		}
		p.act() // what its timers would have done meanwhile
	})
}

func (p *simPage) newPackage() []byte {
	p.sim.seq++
	p.pkg = pack(fmt.Sprint(p.name, " ", p.sim.seq))
	p.sim.junk[PackageIDOf(p.pkg)] = p.habits.junk
	return p.pkg
}

func (p *simPage) send(kind string, m any) { p.link.message(kind, m) }

func (p *simPage) receive(m Message) {
	if p.asleep() {
		p.inbox = append(p.inbox, m)
		return
	}
	p.view.read(p.sim.t, m)
	switch m := m.(type) {
	case Room:
		p.onRoom(m)
	case Refused:
		if p.pend != nil && p.pend.proof == m.Next {
			p.pend, p.turn = nil, time.Time{}
		}
	case Later:
		p.asked, p.next = false, p.sim.now.Add(time.Duration(m.WaitMS)*time.Millisecond)
	case Seat:
		if m.User == user(p.name) {
			p.asked = len(m.Package) > 0
		}
	case Taken:
		p.onTaken(m)
	}
	if p.told && p.view.place.Number == 0 { // there is no group, and asking is free once
		if p.state != nil {
			p.next = time.Time{}
		}
		p.drops()
	}
	p.act()
}

func (p *simPage) onRoom(m Room) {
	if m.Run != p.run { // the server started anew: a number alone says nothing about a state
		p.drops()
	}
	p.run, p.told, p.turn = m.Run, true, time.Time{}
	p.asked = len(p.view.seats[user(p.name)].Package) > 0
	if !p.pinged.IsZero() {
		p.away += p.sim.now.Sub(p.pinged)
	}
	p.pinged = p.sim.now
	if p.state != nil && p.away > AwayFor && !p.habits.flaps {
		p.sim.renewed++
		p.drops()
		p.pend = nil
	} else if p.state != nil && p.number != m.Number {
		p.sim.behind++
	} else if p.state != nil && p.asked {
		p.sim.demanded++
	}
	if c := p.pend; c != nil {
		p.pend = nil
		mine := Claim{Run: m.Run, Number: m.Number, Proof: c.proof}
		if m.Name != nil && *m.Name == mine.Name() { // it was taken while the connection was gone
			p.follow(c, m.Number)
		}
	}
}

func (p *simPage) onTaken(m Taken) {
	mine := p.pend
	p.pend, p.turn = nil, time.Time{}
	st := p.sim.states[string(m.Commit)+string(m.Welcome)]
	switch {
	case m.By == user(p.name):
		if p.asked = false; m.Base == 0 {
			p.away = 0
		}
		p.adopt(mine, m.Number)
	case len(m.Welcome) > 0:
		p.asked, p.away = false, 0
		p.followOrComplain(st, m.Number)
	case p.state == nil || p.number != m.Base:
	default:
		p.followOrComplain(st, m.Number)
	}
}

func (p *simPage) followOrComplain(st *treeState, number uint64) {
	_, in := st.leaves[p.name]
	if in && (st.cannot == nil || !st.cannot(p.name)) {
		p.follow(st, number)
		return
	}
	p.drops()
	p.asked = false
	p.send(KindComplain, Complain{Number: number})
}

func (p *simPage) follow(st *treeState, number uint64) {
	p.adopt(st, number)
	p.send(KindProof, Prove{State: Claim{Run: p.run, Number: number, Proof: st.proof}})
}

func (p *simPage) adopt(st *treeState, number uint64) {
	p.drops()
	p.state, p.number = st, number
}

func (p *simPage) drops() {
	if p.state != nil {
		p.old = append(p.old, oldState{p.state, p.sim.now.Add(oldKeys)})
	}
	p.state = nil
}

// seatWork names what a seat asks for. A new package has a clock of its own.
func seatWork(u uuid.UUID, pkg []byte) string { return fmt.Sprintf("seat %s %s", u, pkg) }

// look finds the work there is, and since when.
func (p *simPage) look() {
	w := map[string]bool{}
	if p.online() {
		for m := range p.state.leaves {
			if m != p.name && p.isIdle(m) { // one clock, however often it comes and goes
				w["out "+m] = true
			}
		}
		for u, s := range p.view.seats {
			if u != user(p.name) && len(s.Package)+len(p.view.proposals[u]) > 0 {
				w[seatWork(u, s.Package)] = true
			}
		}
	} else if p.view.place.Number == 0 {
		w["found"] = true
	}
	maps.DeleteFunc(p.work, func(k string, _ time.Time) bool { return !w[k] })
	for k := range w {
		if _, known := p.work[k]; !known {
			p.work[k] = p.sim.now
		}
	}
}

// ready is the work that can be done now, and since when each piece waits. Whoever has an old key and is here has either a
// package, which is work of its own, or is about to ask. Nothing is done about its old key meanwhile, but the clock runs on.
func (p *simPage) ready() map[string]time.Time {
	w := maps.Clone(p.work)
	maps.DeleteFunc(w, func(what string, _ time.Time) bool {
		member, isOut := strings.CutPrefix(what, "out ")
		return isOut && p.view.seats[user(member)].Status == SeatHere
	})
	return w
}

// isIdle reports whether the member of a leaf does not hold the state: it left, or waits to be let in.
func (p *simPage) isIdle(member string) bool {
	seat, seated := p.view.seats[user(member)]
	return !seated || seat.OldKey
}

func (p *simPage) act() {
	if p.link == nil || !p.told || p.pend != nil || p.closed || p.asleep() {
		return
	}
	p.look()
	if p.habits.act != nil && p.habits.act(p) {
		return
	}
	can := len(p.ready()) > 0 && (p.online() || p.view.place.Number == 0)
	if can && p.leads() {
		p.commit()
		return
	}
	if !p.online() && !p.asked {
		p.ask()
	}
	if can && p.turn.IsZero() {
		p.turn = p.due()
		if p.turn.Before(p.sim.now) {
			p.turn = p.sim.now
		}
		p.turn = p.turn.Add(time.Duration(p.sim.r.Int64N(int64(max(500*time.Millisecond, time.Duration(len(p.view.seats))*20*time.Millisecond)))))
		turn := p.turn
		p.sim.after(turn.Sub(p.sim.now), func() { p.takeTurn(turn) })
	}
}

func (p *simPage) due() time.Time {
	return slices.MinFunc(slices.Collect(maps.Values(p.ready())), time.Time.Compare).Add(p.turnAfter())
}

func (p *simPage) turnAfter() time.Duration {
	if p.habits.guest != "" {
		return 2 * TurnAfter
	}
	return TurnAfter
}

func (p *simPage) takeTurn(turn time.Time) {
	if p.turn != turn || p.link == nil || !p.told || p.pend != nil || p.closed {
		return
	}
	p.turn = time.Time{}
	if p.asleep() {
		return
	}
	p.look()
	if len(p.ready()) > 0 && !p.due().After(p.sim.now) && (p.online() || p.view.place.Number == 0) {
		p.commit()
		return
	}
	p.act()
}

func (p *simPage) ask() {
	if p.sim.now.Before(p.next) {
		p.sim.after(p.next.Sub(p.sim.now)+time.Millisecond, p.act)
		return
	}
	p.next, p.asked = p.sim.now.Add(askEvery), true
	p.send(KindOffer, Offer{Package: p.newPackage()})
}

// commit does all the work there is at once.
func (p *simPage) commit() {
	s := p.sim
	s.seq++
	st := &treeState{id: fmt.Sprint("state ", s.seq)}
	st.leaves = map[string]PackageID{p.name: PackageIDOf([]byte(st.id))}
	st.proof = proof(st.id)
	c := Commit{Next: st.proof}
	if p.online() {
		c.Base = &Claim{Run: p.run, Number: p.number, Proof: p.state.proof}
		c.Commit = []byte(st.id)
		st.leaves = maps.Clone(p.state.leaves)
	}
	for _, name := range slices.Sorted(maps.Values(s.users)) {
		p.part(&c, st, name)
	}
	if c.Base != nil && len(c.Adds)+len(c.Removes)+len(c.Renews) == 0 {
		return
	}
	p.sendCommit(c, st)
}

func (p *simPage) sendCommit(c Commit, st *treeState) {
	s := p.sim
	if len(c.Adds) > 0 {
		c.Welcome = []byte(st.id)
	}
	if p.habits.shape != nil {
		p.habits.shape(p, st)
	}
	s.states[st.id] = st
	p.pend, p.turn = st, time.Time{}
	k := p.link
	s.after(20*time.Millisecond+time.Duration(len(c.Adds))*3*time.Millisecond, func() {
		if p.link == k {
			p.send(KindCommit, c)
		}
	})
}

// part puts what one member needs into a commit.
func (p *simPage) part(c *Commit, st *treeState, name string) {
	if name == p.name {
		return
	}
	_, leaf := st.leaves[name]
	seat := p.view.seats[user(name)]
	id := PackageIDOf(seat.Package)
	since, known := p.work[seatWork(user(name), seat.Package)]
	usable := len(seat.Package) > 0 && !p.sim.junk[id] && len(c.Adds) < MaxAdds
	switch {
	case usable && (c.Base == nil || p.leads() || known && p.sim.now.Sub(since) >= p.turnAfter()): // the first try with a package is the lead's
		c.Adds = append(c.Adds, Add{User: user(name), Package: id})
		st.leaves[name] = id
		if leaf {
			c.Removes = append(c.Removes, user(name))
		}
	case leaf && p.isIdle(name) && seat.Status != SeatHere, leaf && p.sim.junk[id]: // it left, or waits with a package nobody can use
		c.Removes = append(c.Removes, user(name))
		delete(st.leaves, name)
	case leaf && !seat.OldKey && len(p.view.proposals[user(name)]) > 0:
		c.Renews = append(c.Renews, user(name))
	}
}
