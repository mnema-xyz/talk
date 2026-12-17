package sfu

import (
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/pion/webrtc/v4"
)

func candidate(i int) webrtc.ICECandidateInit {
	return webrtc.ICECandidateInit{Candidate: fmt.Sprintf("candidate:%d 1 udp 2130706431 192.0.2.%d 50000 typ host", i, i)}
}

// Candidates gathered while the offer is still being handed over wait for it:
// a browser cannot add a candidate before it has the offer.
func TestServerCandidatesWaitForTheOffer(t *testing.T) {
	var sent []string
	p := &Peer{SendICE: func(c *webrtc.ICECandidateInit) { sent = append(sent, c.Candidate) }}

	p.emitCandidate(candidate(1))
	p.emitCandidate(candidate(2))
	if len(sent) != 0 {
		t.Fatalf("candidates sent before the offer: %v", sent)
	}
	p.offerDelivered()
	if len(sent) != 2 || sent[0] != candidate(1).Candidate || sent[1] != candidate(2).Candidate {
		t.Fatalf("held candidates not released in order: %v", sent)
	}
	p.emitCandidate(candidate(3))
	if len(sent) != 3 {
		t.Fatalf("candidate after the offer was held: %v", sent)
	}
	p.offerDelivered() // a later offer changes nothing
	if len(sent) != 3 {
		t.Fatalf("candidates sent again: %v", sent)
	}
}

func TestServerCandidatesHeldAreBounded(t *testing.T) {
	var sent int
	p := &Peer{SendICE: func(*webrtc.ICECandidateInit) { sent++ }}
	for i := range 3 * maxHeldCandidates {
		p.emitCandidate(candidate(i % 200))
	}
	p.offerDelivered()
	if sent != maxHeldCandidates {
		t.Fatalf("released %d, want %d", sent, maxHeldCandidates)
	}
}

func TestServerCandidatesWithoutSender(t *testing.T) {
	p := &Peer{}
	p.emitCandidate(candidate(1))
	p.offerDelivered()
	p.emitCandidate(candidate(2)) // nobody listens: neither panics nor queues
	if len(p.cands.out) != 0 {
		t.Fatalf("queue = %v", p.cands.out)
	}
}

// A real join: with a slow offer callback the gathered candidates would
// overtake the offer if they were sent as they appear.
func TestJoinSendsOfferBeforeCandidates(t *testing.T) {
	s := newTestSFU(t)
	var mu sync.Mutex
	var order []string
	candidates := make(chan struct{}, 64)
	_, peer, err := s.Join(uuid.New(), uuid.New(), "",
		func(webrtc.SessionDescription) {
			time.Sleep(300 * time.Millisecond) // gathering is well under way
			mu.Lock()
			order = append(order, "offer")
			mu.Unlock()
		},
		func(*webrtc.ICECandidateInit) {
			mu.Lock()
			order = append(order, "candidate")
			mu.Unlock()
			select {
			case candidates <- struct{}{}:
			default:
			}
		})
	if err != nil {
		t.Fatal(err)
	}
	_ = peer
	select {
	case <-candidates:
	case <-time.After(10 * time.Second):
		t.Fatal("no candidate was sent")
	}
	mu.Lock()
	defer mu.Unlock()
	if order[0] != "offer" {
		t.Fatalf("order = %v, want the offer first", order)
	}
}

// A client's candidates can arrive before its answer is applied. They are
// kept and then reach the ICE agent, which the statistics show.
func TestEarlyClientCandidatesAreAppliedWithTheAnswer(t *testing.T) {
	s := newTestSFU(t)
	c := newClient(t)
	offers := make(chan webrtc.SessionDescription, 4)
	_, peer, err := s.Join(uuid.New(), c.id, "", func(o webrtc.SessionDescription) { offers <- o }, nil)
	if err != nil {
		t.Fatal(err)
	}
	var offer webrtc.SessionDescription
	select {
	case offer = <-offers:
	case <-time.After(10 * time.Second):
		t.Fatal("no offer")
	}
	if err := c.pc.SetRemoteDescription(offer); err != nil {
		t.Fatal(err)
	}
	answer, err := c.pc.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gathered := make(chan webrtc.ICECandidateInit, 16)
	c.pc.OnICECandidate(func(ic *webrtc.ICECandidate) {
		if ic != nil {
			gathered <- ic.ToJSON()
		}
	})
	if err := c.pc.SetLocalDescription(answer); err != nil {
		t.Fatal(err)
	}
	var cand webrtc.ICECandidateInit
	select {
	case cand = <-gathered:
	case <-time.After(10 * time.Second):
		t.Fatal("client gathered no candidate")
	}

	// The candidate wins the race against the answer.
	if err := peer.AddRemoteCandidate(cand); err != nil {
		t.Fatalf("early candidate rejected: %v", err)
	}
	peer.candMu.Lock()
	held := len(peer.cands.early)
	peer.candMu.Unlock()
	if held != 1 {
		t.Fatalf("held %d early candidates, want 1", held)
	}

	if err := peer.SetAnswer(answer); err != nil {
		t.Fatal(err)
	}
	peer.candMu.Lock()
	held = len(peer.cands.early)
	peer.candMu.Unlock()
	if held != 0 {
		t.Fatalf("%d early candidates still held after the answer", held)
	}
	// Pion's agent takes a candidate on a goroutine of its own, so it shows up
	// in the statistics shortly after AddICECandidate returned, not with it.
	waitSFUCondition(t, "the early candidate in the ICE statistics", func() bool {
		for _, st := range peer.PC.GetStats() {
			if cs, ok := st.(webrtc.ICECandidateStats); ok && cs.Type == webrtc.StatsTypeRemoteCandidate {
				return true
			}
		}
		return false
	})
}

func TestEarlyClientCandidatesAreBounded(t *testing.T) {
	logs := captureSFULog(t)
	s := newTestSFU(t)
	_, peer, err := s.Join(uuid.New(), uuid.New(), "", func(webrtc.SessionDescription) {}, nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := range maxHeldCandidates {
		if err := peer.AddRemoteCandidate(candidate(i % 200)); err != nil {
			t.Fatalf("candidate %d: %v", i, err)
		}
	}
	if err := peer.AddRemoteCandidate(candidate(250)); err == nil {
		t.Fatal("candidate over the bound accepted")
	}
	if got := logs.String(); !strings.Contains(got, "reason=\"too many candidates before the answer\"") {
		t.Fatalf("overflow not logged with its reason: %s", got)
	}
}

// A rejected candidate is logged at WARN with a reason, without its address,
// and a flood of them does not flood the log.
func TestRejectedRemoteCandidatesAreLoggedRateLimited(t *testing.T) {
	logs := captureSFULog(t)
	s := newTestSFU(t)
	c := newClient(t)
	offers := make(chan webrtc.SessionDescription, 4)
	_, peer, err := s.Join(uuid.New(), c.id, "", func(o webrtc.SessionDescription) { offers <- o }, nil)
	if err != nil {
		t.Fatal(err)
	}
	offer := <-offers
	if err := c.pc.SetRemoteDescription(offer); err != nil {
		t.Fatal(err)
	}
	answer, err := c.pc.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.pc.SetLocalDescription(answer); err != nil {
		t.Fatal(err)
	}
	if err := peer.SetAnswer(answer); err != nil {
		t.Fatal(err)
	}

	bad := webrtc.ICECandidateInit{Candidate: "candidate:1 1 udp notanumber 198.51.100.7 50000 typ host"}
	for range 10 {
		if err := peer.AddRemoteCandidate(bad); err == nil {
			t.Fatal("garbage candidate accepted")
		}
	}
	out := logs.String()
	if n := strings.Count(out, "level=WARN msg=\"sfu remote candidate dropped\""); n != candidateWarnBurst {
		t.Fatalf("logged %d times, want %d: %s", n, candidateWarnBurst, out)
	}
	if !strings.Contains(out, "reason=\"invalid candidate\"") {
		t.Fatalf("reason missing: %s", out)
	}
	if strings.Contains(out, "198.51.100.7") {
		t.Fatalf("candidate address in the log: %s", out)
	}

	// A new window reports what was suppressed.
	peer.candMu.Lock()
	peer.cands.warnWindow = time.Now().Add(-2 * candidateWarnWindow)
	peer.candMu.Unlock()
	_ = peer.AddRemoteCandidate(bad)
	if !strings.Contains(logs.String(), "sfu more remote candidates dropped") {
		t.Fatalf("suppressed count not reported: %s", logs.String())
	}
}

func TestEarlyCandidateRejectedWhenApplied(t *testing.T) {
	logs := captureSFULog(t)
	s := newTestSFU(t)
	_, peer, err := s.Join(uuid.New(), uuid.New(), "", func(webrtc.SessionDescription) {}, nil)
	if err != nil {
		t.Fatal(err)
	}
	// A vetted candidate is held, and Pion refuses it once the connection is
	// gone before the answer arrives.
	if err := peer.AddRemoteCandidate(candidate(1)); err != nil {
		t.Fatalf("held candidate returned %v", err)
	}
	_ = peer.PC.Close()
	peer.applyEarlyCandidates()
	if !strings.Contains(logs.String(), "level=WARN msg=\"sfu remote candidate dropped\" user="+peer.ID.String()+" reason=\"connection closed\"") {
		t.Fatalf("dropped early candidate not logged: %s", logs.String())
	}
}

func TestCandidateDropReasons(t *testing.T) {
	for err, want := range map[error]string{
		errTooManyCandidates:                          "too many candidates before the answer",
		webrtc.ErrNoRemoteDescription:                 "no remote description",
		webrtc.ErrConnectionClosed:                    "connection closed",
		fmt.Errorf("parse: %w", errTooManyCandidates): "too many candidates before the answer",
		fmt.Errorf("boom"):                            "invalid candidate",
	} {
		if got := candidateDropReason(err); got != want {
			t.Errorf("%v: %q, want %q", err, got, want)
		}
	}
}

func TestVetRemoteCandidate(t *testing.T) {
	line := func(addr string) string { return "candidate:1 1 udp 2122260223 " + addr + " 50000 typ host" }
	for addr, policy := range map[string]candidatePolicy{
		"198.51.100.7": {}, "2001:db8::1": {},
		"192.168.1.20": {Private: true}, "10.0.0.3": {Private: true}, "fd00::5": {Private: true},
		"127.0.0.1": {Loopback: true},
	} {
		if err := vetRemoteCandidate(line(addr), policy); err != nil {
			t.Errorf("%s refused: %v", addr, err)
		}
	}
	for _, addr := range []string{
		"127.0.0.1", "::1", "169.254.1.1", "fe80::1", "224.0.0.251", "ff02::fb", "0.0.0.0", "::",
		"::ffff:127.0.0.1", "10.0.0.3", "172.18.0.1", "192.168.1.20", "100.64.0.9", "fd00::5", "::ffff:10.0.0.3",
		"3f2a9c1e-77aa-4c3d-9d54-0c1d9a0b6f11.local", "example.com",
	} {
		if err := vetRemoteCandidate(line(addr), candidatePolicy{}); err == nil {
			t.Errorf("%s: err = %v, want refused", addr, err)
		}
	}
	if err := vetRemoteCandidate("", candidatePolicy{}); err != nil {
		t.Errorf("empty candidate refused: %v", err)
	}
	if err := vetRemoteCandidate("candidate:1 1 udp", candidatePolicy{}); !errors.Is(err, errCandidateInvalid) {
		t.Errorf("short candidate: %v", err)
	}
	// Odd whitespace, controls, a long line and a related address behind a
	// good one are refused alike.
	for _, sep := range []string{"\t", "\v", "\f", "\r", "\u0085", "\u00a0", "\x00", "  "} {
		for _, addr := range []string{"127.0.0.1", "169.254.1.1", "x.local"} {
			c := "candidate:1" + sep + "1" + sep + "udp" + sep + "2122260223" + sep + addr + sep + "50000" + sep + "typ" + sep + "host"
			if err := vetRemoteCandidate(c, candidatePolicy{}); err == nil {
				t.Errorf("%q accepted", c)
			}
			c = "candidate:1 1 udp 1 " + addr + sep + "50000 typ host"
			if err := vetRemoteCandidate(c, candidatePolicy{}); err == nil {
				t.Errorf("%q accepted", c)
			}
		}
	}
	if err := vetRemoteCandidate("candidate:1 1 udp 1 198.51.100.7 5 typ srflx raddr 127.0.0.1 rport 6", candidatePolicy{}); err == nil {
		t.Error("loopback raddr accepted")
	}
	if err := vetRemoteCandidate("candidate:1 1 udp 1 198.51.100.7 5 typ srflx raddr 10.0.0.2 rport 6", candidatePolicy{}); err != nil {
		t.Errorf("private raddr refused: %v", err)
	}
	if err := vetRemoteCandidate("candidate:1 1 udp 1 198.51.100.7 5 typ host "+strings.Repeat("x", maxCandidateLen), candidatePolicy{}); err == nil {
		t.Error("overlong candidate accepted")
	}
}

func TestRemoteCandidateBudgetHoldsAfterTheAnswer(t *testing.T) {
	logs := captureSFULog(t)
	s := newTestSFU(t)
	c := newClient(t)
	offers := make(chan webrtc.SessionDescription, 4)
	_, peer, err := s.Join(uuid.New(), c.id, "", func(o webrtc.SessionDescription) { offers <- o }, nil)
	if err != nil {
		t.Fatal(err)
	}
	offer := <-offers
	if err := c.pc.SetRemoteDescription(offer); err != nil {
		t.Fatal(err)
	}
	answer, err := c.pc.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.pc.SetLocalDescription(answer); err != nil {
		t.Fatal(err)
	}
	if err := peer.SetAnswer(answer); err != nil {
		t.Fatal(err)
	}
	fillBudget(peer, maxRemoteCandidates-1)
	if err := peer.AddRemoteCandidate(candidate(1)); err != nil {
		t.Fatalf("last candidate of the budget: %v", err)
	}
	if err := peer.AddRemoteCandidate(candidate(2)); !errors.Is(err, errCandidateBudget) {
		t.Fatalf("err = %v, want budget", err)
	}
	if err := peer.AddRemoteCandidate(webrtc.ICECandidateInit{Candidate: "candidate:1 1 udp 1 x.local 5 typ host"}); !errors.Is(err, errCandidateAddress) {
		t.Fatalf("mDNS err = %v", err)
	}
	got := logs.String()
	if !strings.Contains(got, "reason=\"candidate budget exhausted\"") || !strings.Contains(got, "reason=\"address refused\"") {
		t.Fatalf("log lacks the reasons: %s", got)
	}
}

func TestLoopbackCandidatesFollowTheAnnouncement(t *testing.T) {
	if !announcesLoopback([]string{"198.51.100.7", "127.0.0.1"}) || announcesLoopback([]string{"198.51.100.7", "x"}) || announcesLoopback(nil) {
		t.Fatal("announcesLoopback")
	}
}

// A candidate Pion refuses although it was vetted (here: the connection is
// gone) is returned and logged.
func TestLiveCandidateRefusedByPion(t *testing.T) {
	logs := captureSFULog(t)
	s := newTestSFU(t)
	c := newClient(t)
	offers := make(chan webrtc.SessionDescription, 4)
	_, peer, err := s.Join(uuid.New(), c.id, "", func(o webrtc.SessionDescription) { offers <- o }, nil)
	if err != nil {
		t.Fatal(err)
	}
	offer := <-offers
	if err := c.pc.SetRemoteDescription(offer); err != nil {
		t.Fatal(err)
	}
	answer, err := c.pc.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.pc.SetLocalDescription(answer); err != nil {
		t.Fatal(err)
	}
	if err := peer.SetAnswer(answer); err != nil {
		t.Fatal(err)
	}
	_ = peer.PC.Close()
	if err := peer.AddRemoteCandidate(candidate(1)); err == nil {
		t.Fatal("candidate accepted by a closed connection")
	}
	if !strings.Contains(logs.String(), "sfu remote candidate dropped") {
		t.Fatalf("refusal not logged: %s", logs.String())
	}
}

// Chrome hides the host address behind a srflx candidate as raddr 0.0.0.0 (or
// ::) with rport 0. The related address is informational, so the candidate
// stands or falls with its own address.
func TestSrflxCandidateWithHiddenRelatedAddressIsAccepted(t *testing.T) {
	for _, rel := range []string{"0.0.0.0", "::"} {
		c := "candidate:842163049 1 udp 1677729535 198.51.100.7 46154 typ srflx raddr " + rel + " rport 0"
		if err := vetRemoteCandidate(c, candidatePolicy{}); err != nil {
			t.Errorf("raddr %s refused: %v", rel, err)
		}
		// Its own address is still vetted.
		bad := "candidate:842163049 1 udp 1677729535 169.254.1.1 46154 typ srflx raddr " + rel + " rport 0"
		if err := vetRemoteCandidate(bad, candidatePolicy{}); err == nil {
			t.Errorf("link-local srflx with raddr %s accepted", rel)
		}
		p := &Peer{}
		got := mustVet(t, p, sdpHead+"a=candidate:"+strings.TrimPrefix(c, "candidate:")+"\r\n")
		if !strings.Contains(got, "198.51.100.7 46154 typ srflx") {
			t.Errorf("answer SDP lost srflx candidate with raddr %s: %q", rel, got)
		}
	}
}

// M4: a member must not be able to make the server open TCP connections or
// send STUN to internal addresses.
func TestTCPAndPrivateCandidatesAreRefused(t *testing.T) {
	cases := []struct {
		name, cand string
		policy     candidatePolicy
		wantErr    bool
	}{
		{"tcp passive public", "1 1 tcp 100 198.51.100.1 9 typ host tcptype passive", candidatePolicy{}, true},
		{"tcp active public", "1 1 tcp 100 198.51.100.1 9 typ host tcptype active", candidatePolicy{}, true},
		{"tcp so public", "1 1 tcp 100 198.51.100.1 9 typ host tcptype so", candidatePolicy{}, true},
		{"tcp passive private even if private allowed", "1 1 tcp 100 10.0.0.5 22 typ host tcptype passive", candidatePolicy{Private: true}, true},
		{"tcp passive loopback even if loopback allowed", "1 1 tcp 100 127.0.0.1 22 typ host tcptype passive", candidatePolicy{Loopback: true, Private: true}, true},
		{"udp private default", "1 1 udp 100 10.0.0.5 9 typ host", candidatePolicy{}, true},
		{"udp docker gateway default", "1 1 udp 100 172.17.0.1 9 typ host", candidatePolicy{}, true},
		{"udp ula default", "1 1 udp 100 fd12::1 9 typ host", candidatePolicy{}, true},
		{"udp loopback default", "1 1 udp 100 127.0.0.1 9 typ host", candidatePolicy{}, true},
		{"udp private opted in", "1 1 udp 100 10.0.0.5 9 typ host", candidatePolicy{Private: true}, false},
		{"udp public", "1 1 udp 100 198.51.100.1 9 typ host", candidatePolicy{}, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := vetRemoteCandidate("candidate:"+c.cand, c.policy)
			if (err != nil) != c.wantErr {
				t.Fatalf("err = %v, wantErr %v", err, c.wantErr)
			}
		})
	}
}

// Refused candidates are not counted against the 64-candidate budget.
func TestRefusedTCPAndPrivateCandidatesCostNoBudget(t *testing.T) {
	p := &Peer{}
	lines := ""
	for i := 0; i < maxRemoteCandidates+10; i++ {
		lines += fmt.Sprintf("a=candidate:%d 1 tcp 100 10.0.0.%d 22 typ host tcptype passive\r\n", i, i%250+1)
		lines += fmt.Sprintf("a=candidate:x%d 1 udp 100 10.1.0.%d 22 typ host\r\n", i, i%250+1)
	}
	got := mustVet(t, p, sdpHead+lines)
	if strings.Contains(got, "a=candidate:") {
		t.Fatalf("refused candidates survived: %s", got)
	}
	if n := len(p.cands.seen); n != 0 {
		t.Fatalf("budget charged %d for refused candidates", n)
	}
}

func TestCandidatePolicyFollowsAnnouncedAddresses(t *testing.T) {
	for _, c := range []struct {
		announced []string
		opt       bool
		want      candidatePolicy
	}{
		{[]string{"203.0.113.7"}, false, candidatePolicy{}},
		{[]string{"203.0.113.7", "192.168.0.10"}, false, candidatePolicy{Private: true}},
		{[]string{"myhome.example.org"}, false, candidatePolicy{}},
		{[]string{"203.0.113.7"}, true, candidatePolicy{Private: true}},
		{[]string{"127.0.0.1"}, false, candidatePolicy{Loopback: true}},
	} {
		s := &SFU{allowPrivate: c.opt}
		if got := s.candidatePolicy(c.announced); got != c.want {
			t.Errorf("announced %v opt %v: %+v, want %+v", c.announced, c.opt, got, c.want)
		}
	}
}

func TestEmbeddedAndReservedCandidateAddressesRefused(t *testing.T) {
	always := []string{
		"64:ff9b::a00:1", "64:ff9b::7f00:1", "64:ff9b:1::a00:1", "::a00:1", "::7f00:1",
		"2002:a00:1::1", "2002:7f00:1::1", "::ffff:0:a00:1", "::ffff:10.0.0.1",
	}
	for _, p := range []candidatePolicy{{}, {Private: true}, {Loopback: true, Private: true}} {
		for _, a := range always {
			if routableCandidateAddress(a, p) {
				t.Errorf("%s accepted under %+v", a, p)
			}
		}
	}
	reserved := []string{"0.1.2.3", "192.0.0.8", "198.18.0.1", "198.19.255.255", "240.0.0.1", "255.255.255.254"}
	for _, a := range reserved {
		if routableCandidateAddress(a, candidatePolicy{}) {
			t.Errorf("%s accepted without Private", a)
		}
		if !routableCandidateAddress(a, candidatePolicy{Private: true}) {
			t.Errorf("%s refused with Private", a)
		}
	}
	for _, a := range []string{"198.51.100.7", "2001:db8::1", "192.0.2.1", "198.20.0.1"} {
		if !routableCandidateAddress(a, candidatePolicy{}) {
			t.Errorf("%s refused", a)
		}
	}
	if !routableCandidateAddress("::1", candidatePolicy{Loopback: true}) {
		t.Error("::1 refused under Loopback")
	}
}
