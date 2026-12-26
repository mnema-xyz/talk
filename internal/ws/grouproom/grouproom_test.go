package grouproom

import (
	"encoding/json"
	"runtime"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/metrics"
	"github.com/mnema-xyz/talk/v4/internal/ws/groupline"
	"github.com/mnema-xyz/talk/v4/internal/ws/groupline/grouplinetest"
)

// inbox is a connection that keeps what it is sent.
type inbox struct {
	mu     sync.Mutex
	got    []message
	closed bool
	broken bool // Deliver panics
}

type message struct {
	Type    string           `json:"type"`
	Payload groupline.ToPage `json:"payload"`
}

func (b *inbox) Deliver(_ events.Event, frame []byte) {
	var m message
	if err := json.Unmarshal(frame, &m); err != nil {
		panic(err)
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.broken {
		panic("a connection that breaks")
	}
	b.got = append(b.got, m)
}

func (b *inbox) Close() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.closed = true
}

func (b *inbox) messages() []message {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.got
}

func (b *inbox) isClosed() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.closed
}

func yes() bool { return true }
func no() bool  { return false }

func pack() groupline.Enter { return groupline.Enter{Package: grouplinetest.KeyPackage("page")} }

func newRooms(t *testing.T) *Rooms {
	r := &Rooms{}
	t.Cleanup(r.Close)
	return r
}

func body(t *testing.T, m any) []byte {
	t.Helper()
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// Many members send at once. Everybody gets the same messages in the same
// order, numbered from 1 without a gap, and with the Talk they belong to.
func TestEverybodyGetsAllMessagesInOneOrder(t *testing.T) {
	r, talk := newRooms(t), uuid.New()
	const members, beats = 12, 40
	boxes, ids := make([]*inbox, members), make([]groupline.Conn, members)
	for i := range boxes {
		boxes[i] = &inbox{}
		ids[i] = r.Enter(talk, uuid.New(), boxes[i], pack(), yes)
	}
	start := len(boxes[members-1].messages())
	watcher := &inbox{}
	r.Enter(talk, uuid.New(), watcher, pack(), yes)
	other := &inbox{}
	r.Enter(talk, uuid.New(), other, pack(), yes)

	var all sync.WaitGroup
	for i, id := range ids {
		all.Go(func() {
			for n := range beats {
				if err := r.Receive(talk, id, groupline.KindBeat, body(t, groupline.Beat{Heartbeat: []byte{byte(i), byte(n)}})); err != nil {
					t.Error(err)
				}
			}
		})
	}
	all.Wait()

	for _, b := range append(boxes, watcher, other) {
		for i, m := range b.messages() {
			if m.Payload.N != uint64(i+1) || m.Payload.ChannelID != talk {
				t.Fatalf("message %d says %d in %s", i+1, m.Payload.N, m.Payload.ChannelID)
			}
		}
	}
	first, second := beatsOf(watcher), beatsOf(other)
	if len(first) != members*beats || len(second) != len(first) {
		t.Fatalf("%d and %d heartbeats arrived, want %d", len(first), len(second), members*beats)
	}
	for i := range first {
		if first[i] != second[i] {
			t.Fatalf("heartbeat %d differs between two members", i)
		}
	}
	if start == 0 {
		t.Error("the last member in was told nothing")
	}
}

func beatsOf(b *inbox) (out []string) {
	for _, m := range b.messages() {
		if m.Type == groupline.KindBeat {
			out = append(out, string(m.Payload.Body))
		}
	}
	return out
}

// Calls can be late: the hub has given the seat to another page, or taken it
// away, while they waited for the Talk's lock.
func TestALateCallDoesNotUndoWhatTheHubDecidedMeanwhile(t *testing.T) {
	r, talk, user := newRooms(t), uuid.New(), uuid.New()
	first, second := &inbox{}, &inbox{}
	r.Enter(talk, user, second, pack(), yes)

	if id := r.Enter(talk, user, first, pack(), no); id != 0 || len(first.messages()) != 0 {
		t.Error("a page that has lost the seat came in")
	}
	r.Gone(talk, user, yes)
	if r.Len() != 1 {
		t.Error("the end of an earlier stay ended the new one")
	}
	r.Gone(talk, user, no)
	if r.Len() != 0 {
		t.Error("the room is still there without a seat")
	}
}

// Every Talk that opens has a run of its own, so nothing from the last call in
// it can be taken for the current state.
func TestATalkThatOpensAgainHasAnotherRun(t *testing.T) {
	r, talk, user := newRooms(t), uuid.New(), uuid.New()
	runs := map[groupline.Run]bool{}
	for range 3 {
		b := &inbox{}
		r.Enter(talk, user, b, pack(), yes)
		var room groupline.Room
		if err := json.Unmarshal(b.messages()[0].Payload.Body, &room); err != nil {
			t.Fatal(err)
		}
		runs[room.Run] = true
		r.Gone(talk, user, no)
	}
	if len(runs) != 3 || runs[groupline.Run{}] {
		t.Errorf("%d runs in 3 calls: %v", len(runs), runs)
	}
}

// Time alone gives the lead away, without anybody calling.
func TestTheLeadPassesOnWithoutAnyCall(t *testing.T) {
	r, talk, next := newRooms(t), uuid.New(), uuid.New()
	r.Enter(talk, uuid.New(), &inbox{}, pack(), yes)
	b := &inbox{}
	id := r.Enter(talk, next, b, pack(), yes)
	for start := time.Now(); time.Since(start) < groupline.SeenFor+2*time.Second; time.Sleep(200 * time.Millisecond) {
		r.Seen(talk, id)
		for _, m := range b.messages() {
			var lead groupline.Lead
			if m.Type == groupline.KindLead && json.Unmarshal(m.Payload.Body, &lead) == nil && lead.Lead != nil && *lead.Lead == next {
				return
			}
		}
	}
	t.Error("a member without a sign of life still leads")
}

// A panic costs the members of that Talk their connections. They come back to
// a new group; the server and other Talks go on.
func TestAPanicStartsTheTalkAnew(t *testing.T) {
	r, talk, elsewhere := newRooms(t), uuid.New(), uuid.New()
	a, b, c := &inbox{}, &inbox{}, &inbox{}
	r.Enter(talk, uuid.New(), a, pack(), yes)
	r.Enter(elsewhere, uuid.New(), c, pack(), yes)
	a.broken = true

	r.Enter(talk, uuid.New(), b, pack(), yes)

	if !a.isClosed() || !b.isClosed() || c.isClosed() {
		t.Errorf("closed: %t, %t, and elsewhere %t", a.isClosed(), b.isClosed(), c.isClosed())
	}
	if r.Len() != 1 {
		t.Errorf("%d rooms, want the other Talk's alone", r.Len())
	}
	back := &inbox{}
	r.Enter(talk, uuid.New(), back, pack(), yes)
	if len(back.messages()) == 0 || back.isClosed() {
		t.Error("nobody can come in any more")
	}
}

func TestNothingRunsOnAfterTheLastSeatOrTheClose(t *testing.T) {
	before := runtime.NumGoroutine()
	r := &Rooms{}
	for range 20 {
		talk, user := uuid.New(), uuid.New()
		r.Enter(talk, user, &inbox{}, pack(), yes)
		r.Gone(talk, user, no)
		r.Enter(uuid.New(), user, &inbox{}, pack(), yes) // stays until the close
	}
	r.Close()
	if id := r.Enter(uuid.New(), uuid.New(), &inbox{}, pack(), yes); id != 0 || r.Len() != 0 {
		t.Error("a closed server opens rooms")
	}
	for deadline := time.Now().Add(5 * time.Second); runtime.NumGoroutine() > before; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("%d goroutines, before %d", runtime.NumGoroutine(), before)
		}
	}
}

// scene is a Talk whose members speak through the package. Its counters start at zero.
type scene struct {
	t     *testing.T
	r     *Rooms
	talk  uuid.UUID
	boxes map[string]*inbox
	ids   map[string]groupline.Conn
	users map[string]uuid.UUID
}

func newScene(t *testing.T, members ...string) *scene {
	metrics.TalkKeyChanges.Reset()
	metrics.TalkKeyTroubles.Reset()
	s := &scene{t: t, r: newRooms(t), talk: uuid.New(), boxes: map[string]*inbox{}, ids: map[string]groupline.Conn{}, users: map[string]uuid.UUID{}}
	for _, m := range members {
		s.boxes[m], s.users[m] = &inbox{}, uuid.New()
		s.ids[m] = s.r.Enter(s.talk, s.users[m], s.boxes[m], groupline.Enter{Package: []byte(m)}, yes)
	}
	return s
}

func (s *scene) send(member, kind string, m any) {
	s.t.Helper()
	if err := s.r.Receive(s.talk, s.ids[member], kind, body(s.t, m)); err != nil {
		s.t.Fatal(err)
	}
}

// calls is how many calls have the Talk or wait for it.
func (s *scene) calls() int {
	s.r.mu.Lock()
	defer s.r.mu.Unlock()
	return s.r.rooms[s.talk].busy
}

func (s *scene) counted(want map[string]uint64) {
	s.t.Helper()
	for what, n := range want {
		if got := metrics.TalkKeyChanges.Sum(0, what) + metrics.TalkKeyTroubles.Sum(0, what); got != n {
			s.t.Errorf("%s: counted %d, want %d", what, got, n)
		}
	}
	sum := uint64(0)
	for _, n := range want {
		sum += n
	}
	if all := metrics.TalkKeyChanges.Total() + metrics.TalkKeyTroubles.Total(); all != sum {
		s.t.Errorf("counted %d in all, want %d", all, sum)
	}
}

func TestTheOperatorSeesWhatBecomesOfTheKeysOfATalk(t *testing.T) {
	s := newScene(t, "anna", "ben", "cleo")
	run := func() (r groupline.Room) {
		if err := json.Unmarshal(s.boxes["anna"].messages()[0].Payload.Body, &r); err != nil {
			t.Fatal(err)
		}
		return r
	}().Run
	first, second := groupline.Proof{1}, groupline.Proof{2}
	add := func(m string) groupline.Add {
		return groupline.Add{User: s.users[m], Package: groupline.PackageIDOf([]byte(m))}
	}

	s.send("ben", groupline.KindCommit, groupline.Commit{Next: first}) // anna leads
	s.send("anna", groupline.KindCommit, groupline.Commit{Next: first})
	s.counted(map[string]uint64{"not_lead": 1, "taken": 1})

	base := &groupline.Claim{Run: run, Number: 1, Proof: first}
	letIn := groupline.Commit{Base: base, Next: second, Commit: []byte("c"), Welcome: []byte("w"), Adds: []groupline.Add{add("ben"), add("cleo")}}
	s.send("anna", groupline.KindCommit, letIn)
	s.send("anna", groupline.KindCommit, letIn)
	s.counted(map[string]uint64{"not_lead": 1, "taken": 2, "not_current": 1})

	s.send("ben", groupline.KindComplain, groupline.Complain{Number: 2})
	s.send("ben", groupline.KindComplain, groupline.Complain{Number: 2}) // said already
	s.counted(map[string]uint64{"not_lead": 1, "taken": 2, "not_current": 1, "complaint": 1})

	s.send("cleo", groupline.KindComplain, groupline.Complain{Number: 2}) // now nobody but its maker can use the group
	for range groupline.AskAtOnce + 1 {
		s.send("ben", groupline.KindOffer, groupline.Offer{Package: grouplinetest.KeyPackage("another")})
	}
	all := map[string]uint64{"not_lead": 1, "taken": 2, "not_current": 1, "complaint": 2, "given_up": 1, "asked_too_often": 1}
	s.counted(all)

	// A panic starts the Talk anew for whoever waits to come in, and the counting of what it gave up with it.
	in := make(chan struct{})
	s.r.Enter(s.talk, uuid.New(), &inbox{}, pack(), func() bool {
		go func() {
			defer close(in)
			s.r.Enter(s.talk, uuid.New(), &inbox{}, pack(), yes)
		}()
		for s.calls() < 2 {
			time.Sleep(time.Millisecond)
		}
		panic("while somebody waits")
	})
	<-in
	s.counted(all)
}

// A member who is connected and has had no key for half a minute is a trouble.
// Before that it only waits its turn.
func TestAMemberCountsAsWithoutAKeyAfterHalfAMinute(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := &Rooms{}
		defer r.Close()
		talk := uuid.New()
		id := r.Enter(talk, uuid.New(), &inbox{}, pack(), yes)
		time.Sleep(30*time.Second - time.Millisecond)
		r.Seen(talk, id) // only who is there counts
		if n := r.WithoutKey(); n != 0 {
			t.Errorf("%d just before 30 seconds", n)
		}
		time.Sleep(time.Millisecond)
		if n := r.WithoutKey(); n != 1 {
			t.Errorf("%d after 30 seconds, want 1", n)
		}
	})
}
