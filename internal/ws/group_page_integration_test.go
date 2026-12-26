//go:build integration

package ws

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/sfu"
	"github.com/mnema-xyz/talk/v4/internal/testutil"
	"github.com/mnema-xyz/talk/v4/internal/ws/groupline"
	"github.com/mnema-xyz/talk/v4/internal/ws/groupline/grouplinetest"
)

// groupTalk is a server with a Talk and pages that sit in it, each over a real
// WebSocket. The pages keep the rules of doc/talk-lead.md; in place of MLS a
// commit is a random text, and whoever has the text has the state.
type groupTalk struct {
	t    *testing.T
	p    *db.Pool
	ch   uuid.UUID
	sfu  *sfu.SFU
	h    *Hub
	srv  *httptest.Server
	size int // of a commit; its welcome has twice as much
	door *doorBook

	mu     sync.Mutex
	states map[string]*groupState // by the text of the commit
	names  map[groupline.Name]string
	pages  []*groupPage
}

type groupState struct {
	text    string
	members map[uuid.UUID]bool
}

func (s *groupState) proof() groupline.Proof { return sha256.Sum256([]byte(s.text)) }

func newGroupTalk(t *testing.T, media bool) *groupTalk {
	t.Helper()
	p := testutil.DB(t)
	testutil.Reset(t, p)
	k := &groupTalk{t: t, p: p, size: 1 << 10, door: &doorBook{noise: 1000, moves: 1000, ended: map[uuid.UUID]string{}}, states: map[string]*groupState{}, names: map[groupline.Name]string{}}
	k.ch = k.newTalk()
	if media {
		s, err := sfu.NewSFU(0, 0, []string{"127.0.0.1"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		k.sfu = s
		t.Cleanup(func() { _ = k.sfu.Close() })
	}
	k.start()
	t.Cleanup(func() {
		for _, page := range k.pages {
			page.drop()
		}
		k.stop()
	})
	return k
}

func (k *groupTalk) newTalk() (id uuid.UUID) {
	k.t.Helper()
	if err := k.p.QueryRow(k.t.Context(), `INSERT INTO channels (name, type) VALUES ('Talk', 'voice') RETURNING id`).Scan(&id); err != nil {
		k.t.Fatal(err)
	}
	return id
}

func (k *groupTalk) start() {
	k.h = NewHub(k.p, uuidAuth{}, k.sfu, nil, perm.NewService(k.p))
	k.h.Guests = k.door
	mux := http.NewServeMux()
	mux.HandleFunc("/", k.h.HandleWebSocket)
	mux.HandleFunc("/guest", k.h.HandleGuestWebSocket)
	k.srv = httptest.NewServer(mux)
	k.h.Origins = []string{k.srv.URL}
}

func (k *groupTalk) stop() {
	k.h.Close()
	k.srv.Close()
}

// groupPage is one tab. Its lock guards everything; what arrives and what time
// brings about both go through act.
type groupPage struct {
	k    *groupTalk
	user uuid.UUID
	tab  string

	mu      sync.Mutex
	conn    *websocket.Conn
	n       uint64
	room    bool // told the room since it came in
	run     groupline.Run
	number  uint64
	lead    *uuid.UUID
	seats   map[uuid.UUID]groupline.SeatInfo
	state   *groupState
	at      uint64 // the number of state
	pending *groupState
	pkg     []byte
	asked   bool
	next    time.Time            // it asks not before
	work    map[string]time.Time // and since when it is there
	since   time.Time            // when it came in
	inAfter time.Duration        // how long it took then until it had the state
	frozen  bool                 // no script runs; the browser goes on answering pings
	idle    bool                 // leads without doing anything
	guest   bool                 // came over a link
	kicked  string               // why the server ended the call
	seen    []string             // the other events it got
	refused []groupline.Reason
	media   *pageMedia    // nil for a page without sound
	stuck   chan struct{} // while it is there, nothing is read from the network
}

// member is a new member with a page that is not connected yet.
func (k *groupTalk) member() *groupPage {
	k.t.Helper()
	u := wsFixtureUser(k.t, k.p)
	return k.tabOf(u.ID)
}

func (k *groupTalk) tabOf(user uuid.UUID) *groupPage {
	page := &groupPage{k: k, user: user, tab: uuid.NewString(), work: map[string]time.Time{}}
	k.pages = append(k.pages, page)
	return page
}

// members come in one after the other and are together.
func (k *groupTalk) members(n int) []*groupPage {
	k.t.Helper()
	var pages []*groupPage
	for range n {
		page := k.member()
		page.join(nil)
		k.until(5*time.Second, "the page is seated", func() bool { return page.is(func(p *groupPage) bool { return p.room }) })
		pages = append(pages, page)
	}
	k.together(5*time.Second, pages...)
	return pages
}

// join connects and takes the seat. more is added to the voice_join.
func (p *groupPage) join(more map[string]any) {
	p.k.t.Helper()
	header := http.Header{"Origin": []string{p.k.srv.URL}, "X-Test-User": []string{p.user.String()}}
	address := "ws" + strings.TrimPrefix(p.k.srv.URL, "http")
	if p.guest {
		address += "/guest"
	}
	conn, _, err := websocket.DefaultDialer.Dial(address, header)
	if err != nil {
		p.k.t.Fatal(err)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.conn, p.room, p.kicked, p.since, p.inAfter = conn, false, "", time.Now(), 0
	enter := groupline.Enter{Package: p.newPackage()}
	if p.state != nil {
		enter.State = &groupline.Claim{Run: p.run, Number: p.at, Proof: p.state.proof()}
	}
	payload := map[string]any{"channel_id": p.k.ch, "media": mediaProtocol, "group": enter, "tab": p.tab}
	maps.Copy(payload, more)
	if p.media != nil {
		p.media.asked = payload["keep_media"] == true
	}
	p.write(events.ClientVoiceJoin, payload)
	go p.read(conn)
	go p.live(conn)
}

func (p *groupPage) newPackage() []byte {
	p.pkg = grouplinetest.KeyPackage(rand.Text())
	return p.pkg
}

// write sends a frame. Callers hold p.mu. An error shows in read as well.
func (p *groupPage) write(kind string, payload any) {
	frame, err := json.Marshal(Event{Type: kind, Payload: payload})
	if err != nil {
		panic(err)
	}
	_ = p.conn.WriteMessage(websocket.TextMessage, frame)
}

func (p *groupPage) send(kind string, m any) {
	body, err := json.Marshal(m)
	if err != nil {
		panic(err)
	}
	p.write(kind, groupline.FromPage{ChannelID: p.k.ch, Body: body})
}

// drop cuts the network connection without a word.
func (p *groupPage) drop() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.conn != nil {
		_ = p.conn.NetConn().Close()
		p.conn = nil
	}
}

// live pings, and does what is due by time.
func (p *groupPage) live(conn *websocket.Conn) {
	every := time.NewTicker(50 * time.Millisecond)
	defer every.Stop()
	for beat := 0; ; beat++ {
		<-every.C
		p.mu.Lock()
		if p.conn != conn {
			p.mu.Unlock()
			return
		}
		if !p.frozen {
			if beat%20 == 0 {
				p.write(events.ClientPing, map[string]any{"t": 1})
			}
			p.act()
		}
		p.mu.Unlock()
	}
}

func (p *groupPage) read(conn *websocket.Conn) {
	for {
		p.mu.Lock()
		stuck := p.stuck
		p.mu.Unlock()
		if stuck != nil {
			<-stuck
		}
		_, frame, err := conn.ReadMessage()
		p.mu.Lock()
		if p.conn == conn && err != nil {
			p.conn, p.room = nil, false
		}
		if p.conn != conn {
			p.mu.Unlock()
			return
		}
		p.receive(frame)
		p.mu.Unlock()
	}
}

func (p *groupPage) receive(frame []byte) {
	var ev struct {
		Type    string          `json:"type"`
		Payload json.RawMessage `json:"payload"`
	}
	if err := json.Unmarshal(frame, &ev); err != nil {
		p.k.t.Errorf("a frame that is no JSON: %v", err)
		return
	}
	switch ev.Type {
	case groupline.KindRoom, groupline.KindRefused, groupline.KindSeat, groupline.KindLead,
		groupline.KindCommit, groupline.KindProposal, groupline.KindLater, groupline.KindBeat:
		p.receiveGroup(ev.Type, ev.Payload)
	case events.VoiceKicked:
		var kick struct {
			ChannelID uuid.UUID `json:"channel_id"`
			Reason    string    `json:"reason"`
		}
		_ = json.Unmarshal(ev.Payload, &kick)
		if kick.ChannelID == p.k.ch {
			p.kicked, p.room, p.state = "kicked "+kick.Reason, false, nil
		}
	default:
		p.seen = append(p.seen, ev.Type)
		if p.media != nil {
			p.media.receive(p, ev.Type, ev.Payload)
		}
	}
}

func (p *groupPage) receiveGroup(kind string, payload json.RawMessage) {
	var m groupline.ToPage
	if err := json.Unmarshal(payload, &m); err != nil || m.ChannelID != p.k.ch {
		p.k.t.Errorf("%s: %v %s", kind, err, payload)
		return
	}
	if p.n++; m.N != p.n && !(m.N == 1 && !p.room) {
		p.k.t.Errorf("%s has number %d after %d", kind, m.N, p.n-1)
	}
	p.n = m.N
	switch kind {
	case groupline.KindRoom:
		p.onRoom(parseBody[groupline.Room](p, m.Body))
	case groupline.KindSeat:
		s := parseBody[groupline.Seat](p, m.Body)
		p.seats[s.User] = groupline.SeatInfo{User: s.User, Status: s.Status, Package: s.Package}
		if s.Status == groupline.SeatGone {
			delete(p.seats, s.User)
		}
		if s.User == p.user {
			p.asked = len(s.Package) > 0
		}
		p.place(s.Place)
	case groupline.KindLead:
		p.place(parseBody[groupline.Lead](p, m.Body).Place)
	case groupline.KindRefused:
		r := parseBody[groupline.Refused](p, m.Body)
		p.refused, p.pending = append(p.refused, r.Reason), nil
		p.place(r.Place)
	case groupline.KindLater:
		wait := parseBody[groupline.Later](p, m.Body).WaitMS
		p.asked, p.next = false, time.Now().Add(time.Duration(wait)*time.Millisecond)
	case groupline.KindCommit:
		p.onTaken(parseBody[groupline.Taken](p, m.Body))
	case groupline.KindBeat:
		p.seen = append(p.seen, kind)
	}
}

func parseBody[M any](p *groupPage, body []byte) (m M) {
	if err := json.Unmarshal(body, &m); err != nil {
		p.k.t.Errorf("a body that is none: %v", err)
	}
	return m
}

func (p *groupPage) place(at groupline.Place) {
	p.number, p.lead = at.Number, at.Lead
	if at.Number == 0 && p.state != nil {
		p.state, p.next = nil, time.Time{}
	}
}

func (p *groupPage) onRoom(m groupline.Room) {
	if m.Run != p.run {
		p.state, p.pending = nil, nil
	}
	p.run, p.room, p.seats = m.Run, true, map[uuid.UUID]groupline.SeatInfo{}
	for _, s := range m.Seats {
		p.seats[s.User] = s
	}
	p.asked = len(p.seats[p.user].Package) > 0
	if mine := p.pending; mine != nil { // was it taken while the connection was gone?
		p.pending = nil
		if m.Name != nil && *m.Name == (groupline.Claim{Run: m.Run, Number: m.Number, Proof: mine.proof()}).Name() {
			p.follow(mine, m.Number)
		}
	}
	if p.asked || p.state != nil && p.at != m.Number { // asked: the server did not accept the state
		p.state = nil
	}
	p.place(m.Place)
	p.arrived()
}

func (p *groupPage) onTaken(m groupline.Taken) {
	p.place(m.Place)
	for u, s := range p.seats {
		s.Proposal = nil
		if u == m.By || slices.ContainsFunc(m.Adds, func(a groupline.Add) bool { return a.User == u }) {
			s.Package = nil
		}
		p.seats[u] = s
	}
	switch {
	case m.By == p.user:
		p.state, p.at, p.asked = p.pending, m.Number, false
	case len(m.Welcome) > 0:
		p.asked = false
		p.follow(p.k.stateOf(m.Welcome[:len(m.Welcome)/2]), m.Number)
	case p.state != nil && p.at == m.Base:
		p.follow(p.k.stateOf(m.Commit), m.Number)
	}
	p.pending = nil
	if p.state != nil {
		if (groupline.Claim{Run: p.run, Number: p.at, Proof: p.state.proof()}).Name() != m.Name {
			p.k.t.Errorf("state %d has another name", m.Number)
		}
		p.k.same(m.Name, p.state.text)
	}
	p.arrived()
}

func (p *groupPage) follow(s *groupState, number uint64) {
	if s == nil || !s.members[p.user] {
		p.state, p.asked = nil, false
		return
	}
	p.state, p.at = s, number
	p.send(groupline.KindProof, groupline.Prove{State: groupline.Claim{Run: p.run, Number: number, Proof: s.proof()}})
}

func (p *groupPage) arrived() {
	if p.state != nil && p.inAfter == 0 {
		p.inAfter = time.Since(p.since)
	}
}

// act asks to be let in, or does the work there is when it is its turn.
func (p *groupPage) act() {
	if !p.room || p.pending != nil {
		return
	}
	if p.state == nil && p.number != 0 {
		clear(p.work)
		if !p.asked && time.Now().After(p.next) {
			p.asked, p.next = true, time.Now().Add(3*time.Second)
			p.send(groupline.KindOffer, groupline.Offer{Package: p.newPackage()})
		}
		return
	}
	c, next := p.plan()
	mine := p.lead != nil && *p.lead == p.user && !p.idle
	if (len(p.work) == 0 || !mine) && !p.isLate() {
		return
	}
	text := p.k.newState(next)
	if c.Next = next.proof(); c.Base != nil {
		c.Commit = text
	}
	if len(c.Adds) > 0 {
		c.Welcome = slices.Concat(text, text)
	}
	p.pending = next
	p.send(groupline.KindCommit, c)
}

// isLate reports whether work has waited so long that anybody may do it.
func (p *groupPage) isLate() bool {
	for _, since := range p.work {
		if time.Since(since) > p.turnAfter()+200*time.Millisecond && !p.idle {
			return true
		}
	}
	return false
}

func (p *groupPage) turnAfter() time.Duration {
	if p.guest {
		return 2 * groupline.TurnAfter
	}
	return groupline.TurnAfter
}

// plan is all the work there is, as one commit without its content.
func (p *groupPage) plan() (groupline.Commit, *groupState) {
	next := &groupState{members: map[uuid.UUID]bool{p.user: true}}
	work := map[string]bool{}
	var c groupline.Commit
	if p.state == nil {
		work["found"] = true
	} else {
		c.Base = &groupline.Claim{Run: p.run, Number: p.at, Proof: p.state.proof()}
		maps.Copy(next.members, p.state.members)
	}
	for u, s := range p.seats {
		if u == p.user || len(s.Package) == 0 || len(c.Adds) == groupline.MaxAdds {
			continue
		}
		c.Adds = append(c.Adds, groupline.Add{User: u, Package: groupline.PackageIDOf(s.Package)})
		if next.members[u] {
			c.Removes = append(c.Removes, u)
		}
		next.members[u], work["in "+string(s.Package)] = true, true
	}
	for u := range next.members {
		if _, seated := p.seats[u]; !seated && u != p.user {
			c.Removes, work["out "+u.String()] = append(c.Removes, u), true
			delete(next.members, u)
		}
	}
	p.watch(work)
	return c, next
}

func (p *groupPage) watch(work map[string]bool) {
	maps.DeleteFunc(p.work, func(w string, _ time.Time) bool { return !work[w] })
	for w := range work {
		if _, known := p.work[w]; !known {
			p.work[w] = time.Now()
		}
	}
}

func (k *groupTalk) newState(s *groupState) []byte {
	text := make([]byte, k.size)
	_, _ = rand.Read(text)
	k.mu.Lock()
	defer k.mu.Unlock()
	s.text = string(text)
	k.states[s.text] = s
	return text
}

func (k *groupTalk) stateOf(text []byte) *groupState {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.states[string(text)]
}

// same checks that a name means the same state for everybody.
func (k *groupTalk) same(name groupline.Name, text string) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if was, known := k.names[name]; known && was != text {
		k.t.Error("one name stands for two states")
	}
	k.names[name] = text
}

func (p *groupPage) locked(f func()) {
	p.mu.Lock()
	defer p.mu.Unlock()
	f()
}

func (p *groupPage) is(f func(*groupPage) bool) (ok bool) {
	p.locked(func() { ok = f(p) })
	return ok
}

func (p *groupPage) standsAt() (number uint64) {
	p.locked(func() { number = p.number })
	return number
}

func (p *groupPage) leads() bool {
	return p.is(func(p *groupPage) bool { return p.room && p.lead != nil && *p.lead == p.user })
}

// together waits until exactly these pages share one state, and returns how long that took.
func (k *groupTalk) together(within time.Duration, pages ...*groupPage) time.Duration {
	k.t.Helper()
	start := time.Now()
	for {
		why := k.apart(pages)
		if why == "" {
			return time.Since(start)
		}
		if time.Since(start) > within {
			k.t.Fatalf("not together after %v: %s", within, why)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func (k *groupTalk) apart(pages []*groupPage) (why string) {
	var first *groupState
	for i, p := range pages {
		p.locked(func() {
			switch {
			case !p.room || p.state == nil:
				why = fmt.Sprintf("page %d is out (seat %t, asked %t, refused %v, %s)", i, p.room, p.asked, p.refused, p.kicked)
			case first == nil:
				first = p.state
			case first != p.state:
				why = fmt.Sprintf("page %d is in another state", i)
			}
		})
		if why != "" {
			return why
		}
	}
	for _, p := range pages {
		if !first.members[p.user] {
			return "somebody is missing in the state"
		}
	}
	if len(first.members) != len(pages) {
		return fmt.Sprintf("%d members in the state, want %d", len(first.members), len(pages))
	}
	return ""
}

// until waits for something that has to happen within a time.
func (k *groupTalk) until(within time.Duration, what string, cond func() bool) time.Duration {
	k.t.Helper()
	start := time.Now()
	for !cond() {
		if time.Since(start) > within {
			k.t.Fatalf("after %v still not: %s", within, what)
		}
		time.Sleep(5 * time.Millisecond)
	}
	return time.Since(start)
}
