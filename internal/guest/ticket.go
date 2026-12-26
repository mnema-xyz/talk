package guest

import (
	"encoding/hex"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"
)

const (
	ticketLife = 5 * time.Minute
	// maxTickets bounds the tickets of ONE link. Beyond it its oldest one ends,
	// so whoever has the code of a link can be in the way there and nowhere
	// else. How many links there are, the members decide.
	maxTickets = 200
)

// ticket is a right code shown a moment ago. It names the link, so the code
// does not travel again.
type ticket struct {
	link, channel uuid.UUID
}

type namedTicket struct {
	name string
	end  time.Time
}

// tickets are kept in memory, those of each link by themselves and the oldest
// first: after a restart the page asks once more.
type tickets struct {
	now    func() time.Time
	mu     sync.Mutex
	byName map[string]ticket
	byLink map[uuid.UUID][]namedTicket
}

func newTickets() *tickets {
	return &tickets{now: time.Now, byName: map[string]ticket{}, byLink: map[uuid.UUID][]namedTicket{}}
}

// give returns the name of a new ticket.
func (t *tickets) give(link, channel uuid.UUID) string {
	var b [16]byte
	mustRandom(b[:])
	name := hex.EncodeToString(b[:])
	t.mu.Lock()
	defer t.mu.Unlock()
	now := t.now()
	for l := range t.byLink {
		t.forgetOld(l, now)
	}
	if len(t.byLink[link]) >= maxTickets {
		t.forget(link, 0)
	}
	t.byName[name] = ticket{link: link, channel: channel}
	t.byLink[link] = append(t.byLink[link], namedTicket{name, now.Add(ticketLife)})
	return name
}

// take returns a ticket and uses it up.
func (t *tickets) take(name string) (ticket, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	k, ok := t.byName[name]
	if !ok {
		return ticket{}, false
	}
	t.forgetOld(k.link, t.now())
	if _, ok = t.byName[name]; !ok {
		return ticket{}, false
	}
	t.forget(k.link, slices.IndexFunc(t.byLink[k.link], func(n namedTicket) bool { return n.name == name }))
	return k, true
}

// forgetOld drops the tickets of a link that ran out.
func (t *tickets) forgetOld(link uuid.UUID, now time.Time) {
	for len(t.byLink[link]) > 0 && !now.Before(t.byLink[link][0].end) {
		t.forget(link, 0)
	}
}

func (t *tickets) forget(link uuid.UUID, i int) {
	of := t.byLink[link]
	delete(t.byName, of[i].name)
	if t.byLink[link] = slices.Delete(of, i, i+1); len(t.byLink[link]) == 0 {
		delete(t.byLink, link)
	}
}
