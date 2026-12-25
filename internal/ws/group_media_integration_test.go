//go:build integration

package ws

import (
	"encoding/json"
	"net"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v3/internal/events"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

// pageMedia is the page's end of its media connection. It sends a packet every
// 20 ms and notes when those of the others arrive.
type pageMedia struct {
	t     *testing.T
	pc    *webrtc.PeerConnection
	mic   *webrtc.TrackLocalStaticRTP
	asked bool // to go on with pc, and not answered yet
	made  int  // how many connections it had
	net   *lossyConn
	muted atomic.Bool

	mu    sync.Mutex
	heard map[string][]time.Time // by the stream, which names the sender
}

func (k *groupTalk) mediaPage() *groupPage {
	k.t.Helper()
	return k.mediaTab(k.member().user)
}

// mediaTab is a tab of a member, with sound.
func (k *groupTalk) mediaTab(user uuid.UUID) *groupPage {
	page := k.tabOf(user)
	page.media = &pageMedia{t: k.t, heard: map[string][]time.Time{}}
	k.t.Cleanup(func() {
		page.drop() // first: it must not get an offer any more that it cannot answer
		page.locked(page.media.close)
	})
	return page
}

func (m *pageMedia) close() {
	if m.pc != nil {
		_ = m.pc.Close()
		_ = m.net.Close()
	}
}

// lossyConn is a network that can swallow everything.
type lossyConn struct {
	net.PacketConn
	lost atomic.Bool
}

func (c *lossyConn) ReadFrom(b []byte) (n int, from net.Addr, err error) {
	for {
		if n, from, err = c.PacketConn.ReadFrom(b); err != nil || !c.lost.Load() {
			return n, from, err
		}
	}
}

func (c *lossyConn) WriteTo(b []byte, to net.Addr) (int, error) {
	if c.lost.Load() {
		return len(b), nil
	}
	return c.PacketConn.WriteTo(b, to)
}

// receive does what the page has to do about its media connection: an offer
// belongs to the one it has, unless it asked to go on with that and was not
// told that it may.
func (m *pageMedia) receive(p *groupPage, kind string, payload json.RawMessage) {
	switch kind {
	case events.WebrtcKept:
		m.asked = false
	case events.WebrtcOffer:
		if m.pc == nil || m.asked {
			m.open()
		}
		var offer webrtc.SessionDescription
		if err := json.Unmarshal(payload, &offer); err != nil {
			m.t.Error(err)
		}
		m.answer(p, offer)
	case events.WebrtcCandidate:
		var c webrtc.ICECandidateInit
		if json.Unmarshal(payload, &c) == nil && m.pc != nil && !m.asked {
			_ = m.pc.AddICECandidate(c)
		}
	}
}

func (m *pageMedia) open() {
	m.close()
	m.asked = false
	m.made++
	settings := webrtc.SettingEngine{}
	settings.SetIncludeLoopbackCandidate(true)
	settings.SetIPFilter(func(ip net.IP) bool { return ip.IsLoopback() })
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	socket, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		m.t.Error(err)
		return
	}
	m.net = &lossyConn{PacketConn: socket}
	settings.SetICEUDPMux(webrtc.NewICEUDPMux(nil, m.net))
	pc, err := webrtc.NewAPI(webrtc.WithSettingEngine(settings)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		m.t.Error(err)
		return
	}
	m.pc = pc
	m.mic, _ = webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus}, "mic", "page")
	if _, err := pc.AddTrack(m.mic); err != nil {
		m.t.Error(err)
	}
	pc.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		for {
			if _, _, err := track.ReadRTP(); err != nil {
				return
			}
			m.mu.Lock()
			m.heard[track.StreamID()] = append(m.heard[track.StreamID()], time.Now())
			m.mu.Unlock()
		}
	})
	go m.speak(pc, m.mic)
}

func (m *pageMedia) speak(pc *webrtc.PeerConnection, mic *webrtc.TrackLocalStaticRTP) {
	for n := uint16(0); pc.ConnectionState() != webrtc.PeerConnectionStateClosed; n++ {
		if !m.muted.Load() {
			_ = mic.WriteRTP(&rtp.Packet{
				Header:  rtp.Header{Version: 2, PayloadType: 111, SequenceNumber: n, Timestamp: uint32(n) * 960},
				Payload: []byte{0xfc, 0xff, 0xfe},
			})
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func (m *pageMedia) answer(p *groupPage, offer webrtc.SessionDescription) {
	if err := m.pc.SetRemoteDescription(offer); err != nil {
		m.t.Error(err)
		return
	}
	answer, err := m.pc.CreateAnswer(nil)
	if err != nil {
		m.t.Error(err)
		return
	}
	gathered := webrtc.GatheringCompletePromise(m.pc)
	if err := m.pc.SetLocalDescription(answer); err != nil {
		m.t.Error(err)
		return
	}
	<-gathered
	p.write(events.ClientWebrtcAnswer, m.pc.LocalDescription())
}

// packets are the arrival times of what sender said.
func (m *pageMedia) packets(sender uuid.UUID) []time.Time {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]time.Time(nil), m.heard[sender.String()]...)
}

func (m *pageMedia) hears(sender uuid.UUID, since time.Time) bool {
	got := m.packets(sender)
	return len(got) > 0 && got[len(got)-1].After(since)
}

// longestGap is the longest time without a packet of sender since a moment.
func (m *pageMedia) longestGap(sender uuid.UUID, since time.Time) (gap time.Duration) {
	last := since
	for _, at := range append(m.packets(sender), time.Now()) {
		if at.After(since) {
			gap, last = max(gap, at.Sub(last)), at
		}
	}
	return gap
}

// inTouch waits until the pages hear each other.
func (k *groupTalk) inTouch(pages ...*groupPage) {
	k.t.Helper()
	since := time.Now()
	k.until(8*time.Second, "all hear each other", func() bool {
		for _, a := range pages {
			for _, b := range pages {
				if a != b && !a.media.hears(b.user, since) {
					return false
				}
			}
		}
		return true
	})
}

// The sound itself, over real connections: a WebSocket drops for a moment, and
// neither side notices. A member who comes in meanwhile is heard as well.
func TestNobodyHearsAGapWhenAConnectionDropsForAMoment(t *testing.T) {
	k := newGroupTalk(t, true)
	alice, bob := k.mediaPage(), k.mediaPage()
	alice.join(nil)
	bob.join(nil)
	k.together(5*time.Second, alice, bob)
	k.inTouch(alice, bob)

	start := time.Now()
	alice.drop()
	time.Sleep(700 * time.Millisecond)
	carol := k.mediaPage()
	carol.join(nil)
	time.Sleep(700 * time.Millisecond)
	alice.join(map[string]any{"resume": true, "keep_media": true})
	k.together(5*time.Second, alice, bob, carol)
	k.inTouch(alice, bob, carol)

	made := 0
	if alice.locked(func() { made = alice.media.made }); made != 1 {
		t.Errorf("the page had %d media connections, want 1", made)
	}
	// 20 ms apart when nothing disturbs them. The WebSocket was gone for 1.4 s.
	const bound = time.Second
	there, back := bob.media.longestGap(alice.user, start), alice.media.longestGap(bob.user, start)
	if there > bound || back > bound {
		t.Errorf("bob did not hear alice for %v, alice did not hear bob for %v", there, back)
	}
	t.Logf("longest gaps %v and %v", there.Round(time.Millisecond), back.Round(time.Millisecond))
}

// After an update many pages are loaded again at once, while the server still has
// their old media connections. Each gets a new one, and all hear each other.
func TestPagesThatAreLoadedAgainTogetherHearEachOther(t *testing.T) {
	const many = 6
	k := newGroupTalk(t, true)
	var before, after []*groupPage
	for range many {
		page := k.mediaPage()
		page.join(nil)
		before = append(before, page)
	}
	k.inTouch(before...)
	for _, page := range before {
		page.drop()
		after = append(after, k.mediaTab(page.user))
	}
	k.until(2*time.Second, "the server has noticed", func() bool {
		return !slices.ContainsFunc(before, func(p *groupPage) bool { return len(k.h.clientsOf(p.user)) > 0 })
	})

	var all sync.WaitGroup
	for _, page := range after {
		all.Go(func() { page.join(map[string]any{"resume": true}) })
	}
	all.Wait()

	k.inTouch(after...)
}

// A page that has lost its media connection as well gets a new one.
func TestAPageThatAsksForMediaThatIsGoneGetsANewConnection(t *testing.T) {
	k := newGroupTalk(t, true)
	alice, bob := k.mediaPage(), k.mediaPage()
	alice.join(nil)
	bob.join(nil)
	k.together(5*time.Second, alice, bob)
	k.inTouch(alice, bob)

	alice.drop()
	k.h.DisconnectUser(alice.user)
	alice.join(map[string]any{"resume": true, "keep_media": true})

	k.inTouch(alice, bob)
	made := 0
	if alice.locked(func() { made = alice.media.made }); made != 2 {
		t.Errorf("the page had %d media connections, want 2", made)
	}
}

// A kick reaches a member whose WebSocket is gone but who is still heard.
func TestAKickedMemberIsSilentAtOnceEvenWithoutAConnection(t *testing.T) {
	k := newGroupTalk(t, true)
	alice, bob := k.mediaPage(), k.mediaPage()
	alice.join(nil)
	bob.join(nil)
	k.together(5*time.Second, alice, bob)
	k.inTouch(alice, bob)
	alice.drop()
	dropped := time.Now()
	k.until(2*time.Second, "alice is still heard", func() bool { return bob.media.hears(alice.user, dropped.Add(300*time.Millisecond)) })

	k.h.KickFromChannel(alice.user, k.ch)

	kicked := time.Now()
	time.Sleep(600 * time.Millisecond)
	if bob.media.hears(alice.user, kicked.Add(300*time.Millisecond)) {
		t.Error("a kicked member was heard for more than 300 ms")
	}
	k.together(time.Second, bob)
}

// The Wi-Fi of a member is gone for so long that the page gives its WebSocket up
// as well. Back again, it goes on with the media connection it had.
func TestAMediaConnectionThatFellSilentWithTheNetworkGoesOn(t *testing.T) {
	k := newGroupTalk(t, true)
	alice, bob := k.mediaPage(), k.mediaPage()
	alice.join(nil)
	bob.join(nil)
	k.together(5*time.Second, alice, bob)
	k.inTouch(alice, bob)
	peer := k.h.clientsOf(alice.user)[0].peer()

	alice.media.net.lost.Store(true)
	k.until(15*time.Second, "the server misses her", func() bool { return !peer.Healthy() })
	alice.drop()
	alice.media.net.lost.Store(false)
	alice.join(map[string]any{"resume": true, "keep_media": true})

	k.inTouch(alice, bob)
	made := 0
	if alice.locked(func() { made = alice.media.made }); made != 1 {
		t.Errorf("the page had %d media connections, want 1", made)
	}
}

// A tab that crashes: its WebSocket ends, and nothing comes over its media
// connection any more. Its seat is held for one that comes back, but its media
// ends soon, or the others would look at the last picture of its shared screen.
// Whoever is only quiet, or has a WebSocket, keeps it.
func TestOnlyThePageThatIsGoneLosesItsMediaBeforeItsSeat(t *testing.T) {
	k := newGroupTalk(t, true)
	k.h.VoiceGrace = time.Minute
	crashed, quiet, connected := k.mediaPage(), k.mediaPage(), k.mediaPage()
	pages := []*groupPage{crashed, quiet, connected}
	for _, page := range pages {
		page.join(nil)
	}
	k.together(5*time.Second, pages...)
	k.inTouch(pages...)
	link := func(p *groupPage) *mediaLink { return k.h.clientsOf(p.user)[0].link() }
	stillConnected := link(connected)

	crashed.media.net.lost.Store(true)
	crashed.drop()
	quiet.media.muted.Store(true)
	quiet.drop()
	connected.media.net.lost.Store(true)
	kept := func(who ...*groupPage) func() bool {
		return func() bool {
			k.h.mu.RLock()
			defer k.h.mu.RUnlock()
			return len(k.h.kept) == len(who) && !slices.ContainsFunc(who, func(p *groupPage) bool { return k.h.kept[voiceKey{p.user, k.ch}] == nil })
		}
	}
	k.until(2*time.Second, "both seats are held", kept(crashed, quiet))

	took := k.until(12*time.Second, "the media of the crashed page ends", kept(quiet))
	t.Logf("after %v", took.Round(100*time.Millisecond))
	time.Sleep(3 * time.Second)

	if !kept(quiet)() {
		t.Error("a page that only listens lost its media")
	}
	if link(connected) != stillConnected || stillConnected.owner.Load() == nil {
		t.Error("a page with a WebSocket lost its media")
	}
	k.h.mu.RLock()
	defer k.h.mu.RUnlock()
	if _, seated := k.h.voice[k.ch][crashed.user]; !seated {
		t.Error("the seat of the crashed page ended with its media")
	}
}
