package groupline

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v3/internal/ws/groupline/grouplinetest"
)

// talk is a Line with pages around it, on a clock of its own. A page is known
// by its member's name; a reloaded page takes the member's place here.
type talk struct {
	t     *testing.T
	line  *Line
	now   time.Time
	conns map[string]Conn
	names map[Conn]string
	last  Conn
	out   []Out
	// onStep sees every call and what came back (examples_test.go).
	onStep func(what, page, kind string, body any, out []Out)
}

var testRun = Run([]byte("run of the tests"))

func newTalk(t *testing.T, members ...string) *talk {
	t.Helper()
	k := &talk{t: t, line: New(testRun), now: time.Unix(1_800_000_000, 0), conns: map[string]Conn{}, names: map[Conn]string{}}
	for _, m := range members {
		k.enter(m, nil)
	}
	return k
}

// grouped is a Talk whose members are all in the group and have proved it.
func grouped(t *testing.T, members ...string) *talk {
	t.Helper()
	k := newTalk(t, members...)
	k.taken(members[0], Commit{Next: proof("founded")})
	if len(members) > 1 {
		k.taken(members[0], k.letIn(members[1:]...))
		k.proveAll()
	}
	return k
}

func user(name string) uuid.UUID { return uuid.NewSHA1(uuid.NameSpaceOID, []byte(name)) }
func pack(name string) []byte    { return grouplinetest.KeyPackage("key package of " + name) }
func proof(name string) Proof    { return sha256.Sum256([]byte("proof of " + name)) }
func add(name string) Add        { return Add{User: user(name), Package: PackageIDOf(pack(name))} }
func users(names ...string) (u []uuid.UUID) {
	for _, n := range names {
		u = append(u, user(n))
	}
	return u
}

func (k *talk) did(what, page, kind string, body any, out []Out) []Out {
	k.out = out
	if k.onStep != nil {
		k.onStep(what, page, kind, body, out)
	}
	return out
}

func (k *talk) enter(page string, holds *Claim) []Out {
	k.last++
	k.conns[page], k.names[k.last] = k.last, page
	m := Enter{State: holds, Package: pack(page)}
	return k.did("enter", page, "", m, k.line.Enter(k.now, k.last, user(page), m))
}

// send hands a message in as the socket does, as JSON.
func (k *talk) send(page, kind string, m any) []Out {
	k.t.Helper()
	body, err := json.Marshal(m)
	if err != nil {
		k.t.Fatal(err)
	}
	out, err := k.line.Receive(k.now, k.conns[page], kind, body)
	if err != nil {
		k.t.Fatalf("%s of %s: %v", kind, page, err)
	}
	return k.did("message", page, kind, m, out)
}

func (k *talk) lose(page string) []Out {
	return k.did("lost", page, "", nil, k.line.Lost(k.now, k.conns[page]))
}

func (k *talk) gone(page string) []Out {
	return k.did("gone", page, "", nil, k.line.Gone(k.now, user(page)))
}

func (k *talk) prove(page string) []Out {
	return k.send(page, KindProof, Prove{State: k.line.current()})
}

func (k *talk) proveAll() {
	for _, s := range slices.Clone(k.line.seats) {
		if s.standing == named && s.conn != 0 {
			k.prove(k.names[s.conn])
		}
	}
}

// wait lets time pass in which only the pages named here give signs of life.
func (k *talk) wait(d time.Duration, awake ...string) (out []Out) {
	for end := k.now.Add(d); k.now.Before(end); {
		k.now = k.now.Add(min(500*time.Millisecond, end.Sub(k.now)))
		for _, page := range awake {
			k.line.Seen(k.now, k.conns[page])
		}
		if o := k.line.Tick(k.now); len(o) > 0 {
			out = append(out, k.did("tick", "", "", nil, o)...)
		}
	}
	return out
}

// from is a commit from the current state that does nothing yet.
func (k *talk) from() Commit {
	base := k.line.current()
	return Commit{Base: &base, Next: proof(fmt.Sprintf("state %d", base.Number+1)), Commit: []byte("commit")}
}

func (k *talk) letIn(members ...string) Commit {
	c := k.from()
	c.Welcome = []byte("welcome")
	for _, m := range members {
		c.Adds = append(c.Adds, add(m))
	}
	return c
}

func (k *talk) removes(members ...string) Commit {
	c := k.from()
	c.Removes = users(members...)
	return c
}

func (k *talk) taken(page string, c Commit) []Out {
	k.t.Helper()
	before := k.line.number
	out := k.send(page, KindCommit, c)
	if why := refusal(out); why != "" || k.line.number != before+1 {
		k.t.Fatalf("the commit of %s was not taken: %q", page, why)
	}
	return out
}

// refused checks that a commit is refused with that reason and changes nothing.
func (k *talk) refused(page string, c Commit, want Reason) {
	k.t.Helper()
	before := asJSON(k.t, k.line.room())
	out := k.send(page, KindCommit, c)
	if why := refusal(out); why != want {
		k.t.Errorf("the commit of %s: refused with %q, want %q", page, why, want)
	}
	if len(out) != 1 || !slices.Equal(out[0].To, []Conn{k.conns[page]}) {
		k.t.Errorf("a refusal goes to its sender alone, got %s", asJSON(k.t, out))
	} else if r := out[0].Message.(Refused); r.Next != c.Next || !r.equal(k.line.place()) {
		k.t.Errorf("the refusal says %s", asJSON(k.t, r))
	}
	if after := asJSON(k.t, k.line.room()); after != before {
		k.t.Errorf("a refused commit changed the room:\n%s\n%s", before, after)
	}
}

func refusal(out []Out) Reason {
	for _, o := range out {
		if r, ok := o.Message.(Refused); ok {
			return r.Reason
		}
	}
	return ""
}

func (k *talk) leads() string {
	if p := k.line.place(); p.Lead != nil {
		return k.names[k.line.lead.conn]
	}
	return ""
}

func (k *talk) wantLead(page, why string) {
	k.t.Helper()
	if got := k.leads(); got != page {
		k.t.Errorf("%s: %q leads, want %q", why, got, page)
	}
}

// told returns the messages of one kind that a page was sent by the last call.
func (k *talk) told(page, kind string) (m []Message) {
	for _, o := range k.out {
		if o.Message.EventName() == kind && slices.Contains(o.To, k.conns[page]) {
			m = append(m, o.Message)
		}
	}
	return m
}

func asJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func withAdds(c Commit, members ...string) Commit {
	for _, m := range members {
		c.Adds = append(c.Adds, add(m))
	}
	c.Welcome = []byte("welcome")
	return c
}
