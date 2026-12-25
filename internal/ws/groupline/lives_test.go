package groupline

import (
	"bytes"
	"fmt"
	"math/rand/v2"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
)

// view is what a page knows of the room from its messages alone.
type view struct {
	seats map[uuid.UUID]SeatInfo
	place Place
	name  Name
	taken []uint64 // the numbers of the commits it was sent
	// proposals of the current state, also of members who left since: a commit on its way may use them.
	proposals map[uuid.UUID][]byte
}

func (v *view) read(t *testing.T, m Message) {
	v.note(t, m)
	if v.place.Number == 0 { // no group, and so nothing to renew
		clear(v.proposals)
		for u, s := range v.seats {
			s.OldKey = false
			v.seats[u] = s
		}
	}
}

func (v *view) note(t *testing.T, m Message) {
	switch m := m.(type) {
	case Room:
		v.seats, v.proposals, v.place = map[uuid.UUID]SeatInfo{}, map[uuid.UUID][]byte{}, m.Place
		for _, s := range m.Seats {
			if s.Proposal != nil {
				v.proposals[s.User] = s.Proposal
			}
			s.Proposal = nil
			v.seats[s.User] = s
		}
		if m.Name != nil {
			v.name = *m.Name
		}
	case Seat:
		v.place = m.Place
		v.seats[m.User] = SeatInfo{User: m.User, Status: m.Status, OldKey: m.OldKey, Package: m.Package}
		if m.Status == SeatGone {
			delete(v.seats, m.User)
		}
	case Lead:
		v.place = m.Place
	case Refused:
		v.place = m.Place
	case Proposal:
		if _, known := v.proposals[m.User]; known || m.Number != v.place.Number {
			t.Errorf("a second proposal of a member in state %d, or one for another state: %d", v.place.Number, m.Number)
		}
		v.proposals[m.User] = m.Proposal
	case Taken:
		if v.place.Number != m.Base {
			t.Errorf("a commit from %d reached a page that was told %d", m.Base, v.place.Number)
		}
		v.place, v.name, v.taken = m.Place, m.Name, append(v.taken, m.Number)
		clear(v.proposals)
		for u, s := range v.seats {
			if u == m.By || lets(m.Adds, u) {
				s.Package = nil
			}
			if u == m.By || lets(m.Adds, u) || slices.Contains(m.Removes, u) {
				s.OldKey = false
			}
			v.seats[u] = s
		}
	}
}

// life is a Talk in which anything happens at random, right or wrong.
type life struct {
	*talk
	r     *rand.Rand
	views map[Conn]*view
	held  map[string]*Claim // the last state each member was in
}

func newLife(t *testing.T, seed uint64) *life {
	l := &life{talk: newTalk(t), r: rand.New(rand.NewPCG(seed, 1)), views: map[Conn]*view{}, held: map[string]*Claim{}}
	l.onStep = func(_, _, _ string, _ any, out []Out) {
		for _, o := range out {
			if len(o.To) == 0 {
				t.Error("a message for nobody")
			}
			for _, c := range o.To {
				if l.views[c] == nil {
					l.views[c] = &view{}
				}
				l.views[c].read(t, o.Message)
			}
		}
	}
	return l
}

func (l *life) step(n int) {
	page := fmt.Sprint("member ", l.r.IntN(6))
	switch x := l.r.IntN(20); {
	case x < 4:
		l.enter(page, l.held[page])
	case x < 5:
		l.enter(page, nil)
	case x < 7:
		l.lose(page)
	case x < 8:
		l.gone(page)
	case x < 9:
		l.send(page, KindOffer, Offer{Package: pack(fmt.Sprint(page, n))})
	case x < 10:
		l.send(page, KindPropose, Propose{Number: l.line.number, Proposal: []byte(fmt.Sprint("update ", n))})
	case x < 11:
		l.wait(time.Duration(l.r.IntN(13))*time.Second, page)
	case x < 12:
		l.send(page, KindComplain, Complain{Number: l.line.number})
	case x < 15:
		if s := l.line.seatOf(user(page)); s != nil && (s.standing == named || s.pkg != nil && l.r.IntN(4) == 0) { // the second: it learnt late that its commit was taken
			l.prove(page)
		}
	default:
		l.send(page, KindCommit, l.work(n))
	}
	for _, s := range l.line.seats {
		if state := l.line.current(); l.line.live && s.standing == proven && s.conn != 0 {
			l.held[l.names[s.conn]] = &state
		}
	}
}

// work is the commit an honest lead would make now.
func (l *life) work(n int) Commit {
	c := Commit{Next: proof(fmt.Sprint(n))}
	if l.line.live {
		base := l.line.current()
		c.Base, c.Commit = &base, []byte("commit")
	}
	for _, s := range l.line.seats {
		if s.pkg == nil || s == l.line.lead {
			continue
		}
		c.Welcome = []byte("welcome")
		c.Adds = append(c.Adds, Add{User: s.user, Package: PackageIDOf(s.pkg)})
		if _, in := l.line.names[s.user]; in && l.line.live {
			c.Removes = append(c.Removes, s.user)
		}
	}
	return c
}

func sameSeat(a, b SeatInfo) bool {
	return a.User == b.User && a.Status == b.Status && a.OldKey == b.OldKey && bytes.Equal(a.Package, b.Package)
}

func (l *life) check() {
	l.t.Helper()
	room := l.line.room()
	if lead := l.line.lead; lead != nil && (lead.conn == 0 || l.line.live && !lead.onLine()) {
		l.t.Error("somebody leads who cannot")
	}
	for _, s := range l.line.seats {
		if s.pkg != nil && s.onLine() {
			l.t.Error("a member waits although it is on the line")
		}
		if s.conn == 0 {
			continue
		}
		v := l.views[s.conn]
		if !v.place.equal(room.Place) || room.Name != nil && v.name != *room.Name {
			l.t.Errorf("a page was told %s, the place is %s", asJSON(l.t, v.place), asJSON(l.t, room.Place))
		}
		if len(v.seats) != len(room.Seats) {
			l.t.Errorf("a page knows %d seats of %d", len(v.seats), len(room.Seats))
		}
		for _, seat := range room.Seats {
			seat.Proposal = nil // see below
			if got := v.seats[seat.User]; !sameSeat(got, seat) {
				l.t.Errorf("a page knows the seat %s, it is %s", asJSON(l.t, got), asJSON(l.t, seat))
			}
		}
		l.checkProposals(s.user, v)
	}
}

// checkProposals looks at the renewals the others proposed, whether they have a seat or not.
func (l *life) checkProposals(me uuid.UUID, v *view) {
	l.t.Helper()
	others := 0
	for u, f := range l.line.names {
		if u == me || f.proposal == nil { // its own is not sent back to it
			continue
		}
		others++
		if !bytes.Equal(v.proposals[u], f.proposal) {
			l.t.Errorf("a page knows the proposal %q, it is %q", v.proposals[u], f.proposal)
		}
	}
	if _, mine := v.proposals[me]; len(v.proposals) != others && !(mine && len(v.proposals) == others+1) {
		l.t.Errorf("a page knows %d proposals, there are %d", len(v.proposals), others)
	}
}

func TestEveryPageKnowsTheRoomFromItsMessagesWhateverHappens(t *testing.T) {
	const parts = 4
	for part := range uint64(parts) {
		t.Run(fmt.Sprint("part ", part+1), func(t *testing.T) {
			t.Parallel()
			commits := 0
			for seed := part; seed < 200; seed += parts {
				commits += live(t, seed)
			}
			if commits < 1000 {
				t.Errorf("only %d commits reached a page: the lives show nothing", commits)
			}
		})
	}
}

// live runs one life and returns how many commits reached a page.
func live(t *testing.T, seed uint64) (commits int) {
	t.Helper()
	l := newLife(t, seed)
	for n := range 250 {
		l.step(n)
		if l.check(); t.Failed() {
			t.Fatalf("seed %d, step %d", seed, n)
		}
	}
	for _, v := range l.views {
		for i := 1; i < len(v.taken); i++ {
			if v.taken[i] != v.taken[i-1]+1 {
				t.Fatalf("seed %d: a page was sent the commits %v", seed, v.taken)
			}
		}
		commits += len(v.taken)
	}
	return commits
}
