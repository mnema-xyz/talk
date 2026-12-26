package guest

import (
	"crypto/sha256"
	"encoding/hex"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
)

const (
	// maxOpen is how many people may wait at one link at once.
	maxOpen = 3
	// maxOpenPerAddress is how many of one address may wait at once, over all
	// links: one address alone cannot fill a link.
	maxOpenPerAddress = 2
	// noKept is how long a no holds for an address at a link. Until then nobody
	// is asked again, and the page is told what it is told without an answer.
	noKept = 10 * time.Minute
	// questionLife is how long a question lives at most, pageLost how long it
	// outlasts a page that does not ask any more, and placeKept how long the
	// place of somebody who was let in waits for their page.
	questionLife = 2 * time.Minute
	pageLost     = 30 * time.Second
	placeKept    = 30 * time.Second
	// tellAgain is how often it is looked again who may answer. Who is new gets
	// the question, and so does a page that was loaded again.
	tellAgain = 10 * time.Second
)

// What a page that waits is told (WaitAnswer.State).
const (
	waitOpen = "waiting"
	// waitNoAnswer is a no as well as no answer at all, or the page could tell
	// that somebody is there.
	waitNoAnswer = "no_answer"
	waitClosed   = "closed"
	waitFull     = "full"
	// waitLetIn is told by starting the visit.
	waitLetIn = "let_in"
)

var errAsking = &httpx.APIError{Status: 429, Code: httpx.CodeRateLimited, Message: "somebody from this network is asking already: try again in a moment", RetryAfter: pageLost}

// waitKey is what is kept of the handle of a page that waits.
type waitKey [sha256.Size]byte

// question is somebody who waits for a yes.
type question struct {
	id    uuid.UUID
	key   waitKey
	entry entry
	link  Link

	asked, polled time.Time
	// told are the members who have the question on their screens.
	told   []uuid.UUID
	toldAt time.Time
	// answering: somebody's yes is being carried out.
	answering bool
	// guest is who they became, state why it is over; overAt is when.
	guest  uuid.UUID
	state  string
	overAt time.Time
	// started: the page came for the visit.
	started bool
}

// waiting holds the questions, in memory like the tickets: after a restart the
// page is told that nobody answered.
type waiting struct {
	now   func() time.Time
	mu    sync.Mutex
	byKey map[waitKey]*question
	byID  map[uuid.UUID]*question
	// refused is when a member said no to somebody.
	refused map[asker]time.Time
}

// asker is an address at a link.
type asker struct {
	address string
	link    uuid.UUID
}

func newWaiting() *waiting {
	return &waiting{now: time.Now, byKey: map[waitKey]*question{}, byID: map[uuid.UUID]*question{}, refused: map[asker]time.Time{}}
}

// add stores a question and returns the handle its page asks with. allowed is
// asked last, so what is refused before it uses up no limit. Whoever was told
// no a moment ago gets a handle no question stands behind, which answers
// waitNoAnswer.
func (w *waiting) add(e entry, l Link, allowed func() error) (handle string, q question, err error) {
	var b [16]byte
	mustRandom(b[:])
	handle = hex.EncodeToString(b[:])
	w.mu.Lock()
	defer w.mu.Unlock()
	if at, ok := w.refused[asker{e.address, l.ID}]; ok && w.now().Sub(at) < noKept {
		return handle, question{}, nil
	}
	atLink, atAddress := 0, 0
	for _, o := range w.byID {
		if o.state != waitOpen {
			continue
		}
		if o.entry.address == e.address {
			atAddress++
		}
		if o.link.ID == l.ID {
			atLink++
		}
	}
	if atAddress >= maxOpenPerAddress {
		return "", question{}, errAsking
	}
	if atLink >= maxOpen {
		return "", question{}, errFull
	}
	if err := allowed(); err != nil {
		return "", question{}, err
	}
	now := w.now()
	n := &question{id: uuid.New(), key: sha256.Sum256([]byte(handle)), entry: e, link: l, asked: now, polled: now, state: waitOpen}
	w.byKey[n.key], w.byID[n.id] = n, n
	return handle, *n, nil
}

// poll notes that the page of a question is there, and returns the question as
// it was before.
func (w *waiting) poll(key waitKey) (question, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	q := w.byKey[key]
	if q == nil || w.overdue(q) {
		return question{}, false
	}
	before := *q
	q.polled = w.now()
	q.started = q.guest != uuid.Nil
	return before, true
}

// open returns a question that can still be answered.
func (w *waiting) open(id uuid.UUID) (question, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	q := w.byID[id]
	if q == nil || q.state != waitOpen || q.answering || w.overdue(q) {
		return question{}, false
	}
	return *q, true
}

// overdue reports whether the time of a question, or of its outcome, is up.
func (w *waiting) overdue(q *question) bool {
	now := w.now()
	if q.state != waitOpen {
		return now.Sub(q.overAt) >= placeKept
	}
	return !q.answering && (now.Sub(q.asked) >= questionLife || now.Sub(q.polled) >= pageLost)
}

// answer has the first who answers carry it out, and nobody else. do says how
// it ended: who came in, or why nobody did; an empty state leaves the question
// open.
func (w *waiting) answer(id uuid.UUID, do func(question) (guest uuid.UUID, state string, err error)) (first bool, err error) {
	w.mu.Lock()
	q := w.byID[id]
	if q == nil || q.state != waitOpen || q.answering || w.overdue(q) {
		w.mu.Unlock()
		return false, nil
	}
	q.answering = true
	copied := *q
	w.mu.Unlock()

	var guest uuid.UUID
	var state string
	defer func() { // also after a panic: nobody must wait behind it for ever
		w.mu.Lock()
		defer w.mu.Unlock()
		q.answering = false
		if state != "" {
			q.guest, q.state, q.overAt = guest, state, w.now()
		}
	}()
	guest, state, err = do(copied)
	return true, err
}

// refuse remembers a no.
func (w *waiting) refuse(q question) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.refused[asker{q.entry.address, q.link.ID}] = w.now()
}

// tellNow reports whether it is time to look who may answer.
func (w *waiting) tellNow(id uuid.UUID) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	q := w.byID[id]
	if q == nil || q.state != waitOpen || !q.toldAt.IsZero() && w.now().Sub(q.toldAt) < tellAgain {
		return false
	}
	q.toldAt = w.now()
	return true
}

// tell notes who has an open question on their screens now, and calls send
// with who had it before. The lock is held meanwhile, so that no question
// comes after its end.
func (w *waiting) tell(id uuid.UUID, to []uuid.UUID, send func(q question, before []uuid.UUID)) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if q := w.byID[id]; q != nil && q.state == waitOpen {
		before := q.told
		q.told = to
		send(*q, before)
	}
}

// tellEnd is tell for a question that is over; one that is still open stays.
func (w *waiting) tellEnd(id uuid.UUID, send func(q question, before []uuid.UUID)) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if q := w.byID[id]; q != nil && q.state != waitOpen {
		before := q.told
		q.told = nil
		send(*q, before)
	}
}

// takeOverdue forgets what is over and returns it.
func (w *waiting) takeOverdue() []question {
	w.mu.Lock()
	defer w.mu.Unlock()
	for who, at := range w.refused {
		if w.now().Sub(at) >= noKept {
			delete(w.refused, who)
		}
	}
	var out []question
	for id, q := range w.byID {
		if w.overdue(q) {
			delete(w.byID, id)
			delete(w.byKey, q.key)
			out = append(out, *q)
		}
	}
	return out
}
