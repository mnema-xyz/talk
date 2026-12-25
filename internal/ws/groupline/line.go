// Package groupline orders the media group of a Talk (doc/talk-lead.md). The
// server never has the group's keys and does not look into its messages, apart
// from the public keys of a key package (usablekey.go). But it decides their
// order: it keeps the number and the proof of the group's current state, says
// who leads, and takes a commit only if it starts from that state. So everybody
// goes through the same states, one after the other.
//
// The package has no sockets, no goroutines and no clock of its own. Its
// caller serialises the calls for one Talk, passes the time in, and sends what
// comes back in the order it comes.
package groupline

import (
	"maps"
	"slices"
	"time"

	"github.com/google/uuid"
)

const (
	// SeenFor is how long a page counts as there after its last sign. It pings
	// every 5 seconds.
	SeenFor = 6 * time.Second
	// SilentLimit is the silence after which the pages remove a member that is
	// connected. The server takes that a round of their own check earlier.
	SilentLimit = 20 * time.Minute
	SilentFor   = SilentLimit - 30*time.Second
	// RenewEvery is how often a member's key is renewed at most: that of the lead
	// with a commit without any work, that of anybody else as it proposed. Each
	// renewal is a new key for everybody.
	RenewEvery = time.Minute
	// AwayFor is for how long in total a member may be without a connection and
	// still go on with the key it has (rule 8). The pages keep to it themselves;
	// the server holds one to it that does not.
	AwayFor = 15 * time.Second
	// KeyFor is how long a key may go without a renewal. The pages renew theirs
	// after half an hour and stop themselves after 40 minutes. They all stop when
	// for 45 minutes nothing proves that a member is there, and a renewal can be
	// all that does: heartbeats the server cannot check.
	KeyFor = 42 * time.Minute
)

// Conn names a connection. 0 is none.
type Conn uint64

// Out is a message for some connections.
type Out struct {
	To      []Conn
	Message Message
}

// standing says how far a seat has come on the line.
type standing uint8

const (
	off    standing = iota // does not hold the current state
	named                  // should hold it: it was there before a commit, or the commit let it in
	proven                 // has shown that it holds it
)

type seat struct {
	user     uuid.UUID
	link     uuid.UUID // over which a guest came, Nil for a member
	conn     Conn      // 0 while the seat is held for a dropped connection
	standing standing
	pkg      []byte    // waits to be let in with this package
	waits    time.Time // since when it waits, until it proves the state; zero if it does not
	offered  time.Time // when that package came
	deaf     time.Time // since when it has not shown that it holds the current state
	seen     time.Time
	beat     time.Time // its last heartbeat, or when it came or was let in
}

func (s *seat) onLine() bool { return s.standing != off }

// leaveLine is for a member that does not hold the current state any more.
func (s *seat) leaveLine() {
	s.standing = off
}

func (s *seat) startWaiting(now time.Time) {
	if s.waits.IsZero() {
		s.waits = now
	}
}

func (s *seat) there(now time.Time) bool { return s.conn != 0 && now.Sub(s.seen) <= SeenFor }

// Line is the media group of one Talk as the server sees it.
type Line struct {
	run    Run
	number uint64 // of the last state there was; never given twice
	proof  Proof
	live   bool                // whether there is a group now
	names  map[uuid.UUID]*leaf // whom the taken commits left in the group
	seats  []*seat             // the queue: seated longest first
	lead   *seat
	said   Place // the last place everybody was told

	missing time.Time // since when there is no group, although somebody could found one
	moved   time.Time // when somebody but its maker last held the state
	// movedMember is the same, but only for members.
	movedMember time.Time
	maker       uuid.UUID // of the last commit
	// madeByGuest says that the maker is one.
	madeByGuest bool
	asking      allowance
	// came holds the guests who have had their first try, in this run and since a group was last given up.
	came map[uuid.UUID]bool
	// renewed is when a member's key was, by a commit of its own without any work or as it proposed. Like the allowance it
	// belongs to the member: leaving and coming back in one breath changes nothing.
	renewed map[uuid.UUID]time.Time
	// GivenUp counts the groups that were given up because they could not let anybody in (rule 6).
	GivenUp uint64
}

// New returns a Line without seats. run must be random.
func New(run Run) *Line {
	return &Line{run: run, names: map[uuid.UUID]*leaf{}, asking: allowance{}, came: map[uuid.UUID]bool{}, renewed: map[uuid.UUID]time.Time{}}
}

// Empty reports whether nobody has a seat any more, not even a held one.
func (l *Line) Empty() bool { return len(l.seats) == 0 }

// WithoutKey counts the members who are there and have not held the current state
// for at least that long, although every commit is followed within a moment: they
// hear nobody, and nobody hears them.
func (l *Line) WithoutKey(now time.Time, long time.Duration) (n int) {
	for _, s := range l.seats {
		if s.there(now) && waited(now, s.deaf, long) {
			n++
		}
	}
	return n
}

// Enter seats a page. It takes the member's seat over from an earlier
// connection, which counts no longer. A page that holds the current state goes
// on in it and keeps its place in the queue, unless its member was away for too
// long; any other waits with its package, at the end, or without it when it asks
// too often. It is told the whole room.
func (l *Line) Enter(now time.Time, conn Conn, user uuid.UUID, m Enter) []Out {
	was := l.seatOf(user)
	s := &seat{user: user, link: m.Link, conn: conn, seen: now, beat: now}
	if was != nil {
		s.beat, s.waits, s.deaf = was.beat, was.waits, was.deaf
	}
	var out []Out
	holds := m.State != nil && l.mayGoOn(now, user, *m.State)
	if holds {
		s.standing, s.waits = proven, time.Time{}
	} else {
		out = l.ask(now, s, m.Package)
	}
	if at := slices.Index(l.seats, was); was != nil && holds && was.onLine() {
		l.seats[at] = s
	} else {
		l.unseat(was)
		l.seats = append(l.seats, s)
	}
	l.choose(now)
	out = append(out, Out{To: []Conn{conn}, Message: l.room()})
	return l.finish(slices.Concat(out, l.proposalsWithoutSeat(conn), []Out{l.tellSeat(s, SeatHere, s)}))
}

// ask lets a page wait with its package, or tells it when it may ask again.
func (l *Line) ask(now time.Time, s *seat, pkg []byte) []Out {
	s.startWaiting(now)
	if wait := l.payToAsk(now, s); wait > 0 {
		s.pkg = nil
		return []Out{{To: []Conn{s.conn}, Message: Later{WaitMS: int64((wait + time.Millisecond - 1) / time.Millisecond)}}}
	}
	s.pkg, s.offered = pkg, now
	return nil
}

// Seen notes a sign of life, an answered ping for one.
func (l *Line) Seen(now time.Time, conn Conn) {
	if s := l.seatAt(conn); s != nil {
		s.seen = now
	}
}

// Tick does what only time brings about: it passes the lead on when the one who
// has it gives no sign any more, and ends what is waited for in vain. The caller
// calls it about twice a second.
func (l *Line) Tick(now time.Time) []Out {
	l.asking.forget(now)
	maps.DeleteFunc(l.renewed, func(u uuid.UUID, _ time.Time) bool { return !l.renewedLately(now, u) })
	l.choose(now)
	return l.finish(l.endVain(now))
}

// Lost holds the seat of a connection that dropped. It keeps its place in the
// queue, and never leads. The caller decides how long, and ends it with Gone.
func (l *Line) Lost(now time.Time, conn Conn) []Out {
	s := l.seatAt(conn)
	if s == nil {
		return nil
	}
	s.conn, s.pkg = 0, nil
	l.choose(now)
	return l.finish([]Out{l.tellSeat(s, SeatHeld, nil)})
}

// Gone ends a member's seat: it left, was removed, or did not come back.
func (l *Line) Gone(now time.Time, user uuid.UUID) []Out {
	s := l.seatOf(user)
	if s == nil {
		return nil
	}
	l.unseat(s)
	l.choose(now)
	return l.finish([]Out{l.tellSeat(s, SeatGone, nil)})
}

func (l *Line) prove(now time.Time, s *seat, m Prove) []Out {
	if !l.mayGoOn(now, s.user, m.State) {
		return nil // a commit overtook it, or it needs a new key
	}
	if s.standing != proven && s.user != l.maker {
		l.noteMoved(now, s)
	}
	wasOut := s.pkg != nil || l.hasOldKey(s)
	s.standing, s.pkg, s.waits = proven, nil, time.Time{}
	l.choose(now)
	if !wasOut {
		return l.finish(nil)
	}
	// Told to s as well: it must not go on believing that it waits, or it would not ask when it has to.
	return l.finish([]Out{l.tellSeat(s, SeatHere, nil)})
}

// leave takes a member off the line because it says that it does not hold the
// state. That costs it its place in the queue and the lead: whoever could keep
// them could found a group, leave it at once, and keep everybody else out.
func (l *Line) leave(s *seat) {
	s.leaveLine()
	l.toEnd(s)
	if l.lead == s {
		l.lead = nil
	}
}

// offer asks to be let in, because the page does not hold the current state.
func (l *Line) offer(now time.Time, s *seat, m Offer) []Out {
	if s.onLine() {
		l.leave(s)
	}
	out := l.ask(now, s, m.Package)
	l.choose(now)
	return l.finish(append(out, l.tellSeat(s, SeatHere, nil)))
}

func (l *Line) heartbeat(now time.Time, s *seat, m Beat) []Out {
	s.beat = now
	return l.finish([]Out{{To: l.conns(s), Message: Heard{User: s.user, Heartbeat: m.Heartbeat}}})
}

// choose ends a group nobody holds any more and finds out who leads: the one
// who does for as long as it is on the line and there, else the one seated
// longest, members before guests. Without a group anybody can lead, and founds
// one. While nobody who could gives a sign, nobody leads.
func (l *Line) choose(now time.Time) {
	defer l.watch(now)
	if l.live && !slices.ContainsFunc(l.seats, (*seat).onLine) {
		l.end()
	}
	can := func(s *seat) bool { return s.there(now) && (s.onLine() || !l.live) }
	if l.lead != nil && slices.Contains(l.seats, l.lead) && can(l.lead) && !l.hasBetterLead(can) {
		return
	}
	l.lead = nil
	for _, s := range l.seats {
		if can(s) && (l.lead == nil || l.lead.isGuest() && !s.isGuest()) {
			l.lead = s
		}
	}
}

func (l *Line) current() Claim { return Claim{Run: l.run, Number: l.number, Proof: l.proof} }

// mayGoOn reports whether a member that says it holds a state may go on in it.
// It must be the current one, and one who was away for too long needs a new key.
func (l *Line) mayGoOn(now time.Time, user uuid.UUID, c Claim) bool {
	f := l.names[user]
	return l.isCurrent(c) && (f == nil || f.away+since(now, f.apart) <= AwayFor)
}

func (l *Line) isCurrent(c Claim) bool { return l.live && c.equal(l.current()) }

func (l *Line) seatOf(user uuid.UUID) *seat {
	for _, s := range l.seats {
		if s.user == user {
			return s
		}
	}
	return nil
}

func (l *Line) seatAt(conn Conn) *seat {
	for _, s := range l.seats {
		if s.conn == conn && conn != 0 {
			return s
		}
	}
	return nil
}

func (l *Line) unseat(s *seat) {
	l.seats = slices.DeleteFunc(l.seats, func(o *seat) bool { return o == s })
}

func (l *Line) place() Place {
	p := Place{}
	if l.live {
		p.Number = l.number
	}
	if l.lead != nil {
		p.Lead = &l.lead.user
	}
	return p
}

// conns lists the connections of all seats but one.
func (l *Line) conns(but *seat) []Conn {
	to := make([]Conn, 0, len(l.seats))
	for _, s := range l.seats {
		if s != but && s.conn != 0 {
			to = append(to, s.conn)
		}
	}
	return to
}

// finish returns the messages somebody gets, and tells the place to everybody
// who does not learn from them that it changed.
func (l *Line) finish(out []Out) []Out {
	out = slices.DeleteFunc(out, func(o Out) bool { return len(o.To) == 0 })
	p := l.place()
	if p.equal(l.said) {
		return out
	}
	l.said = p
	knows := map[Conn]bool{}
	for _, o := range out {
		if m, ok := o.Message.(interface{ placed() Place }); ok && m.placed().equal(p) {
			for _, c := range o.To {
				knows[c] = true
			}
		}
	}
	rest := slices.DeleteFunc(l.conns(nil), func(c Conn) bool { return knows[c] })
	if len(rest) > 0 {
		out = append(out, Out{To: rest, Message: Lead{p}})
	}
	return out
}

func (l *Line) tellSeat(s *seat, status SeatStatus, but *seat) Out {
	return Out{To: l.conns(but), Message: Seat{User: s.user, Status: status, Guest: s.isGuest(), OldKey: l.hasOldKey(s), Package: s.pkg, Place: l.place()}}
}

// room tells everything.
func (l *Line) room() Room {
	r := Room{Run: l.run, Seats: make([]SeatInfo, 0, len(l.seats)), Place: l.place()}
	if l.live {
		name := l.current().Name()
		r.Name = &name
	}
	for _, s := range l.seats {
		status := SeatHere
		if s.conn == 0 {
			status = SeatHeld
		}
		info := SeatInfo{User: s.user, Status: status, Guest: s.isGuest(), OldKey: l.hasOldKey(s), Package: s.pkg}
		if f := l.names[s.user]; f != nil {
			info.Proposal = f.proposal
		}
		r.Seats = append(r.Seats, info)
	}
	return r
}
