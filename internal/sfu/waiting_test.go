package sfu

import (
	"io"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v3/internal/metrics"
	"github.com/pion/interceptor"
	"github.com/pion/logging"
	"github.com/pion/rtp"
	"github.com/pion/transport/v5/packetio"
	"github.com/pion/webrtc/v4"
)

// waitingRemote is a publisher's track whose packets came in while the
// forwarding loop was held up: they are read from a real stream buffer. It ends
// when nothing waits any more.
type waitingRemote struct{ *rtpBuffer }

func (w waitingRemote) Read(p []byte) (int, interceptor.Attributes, error) {
	if w.Count() == 0 {
		return 0, nil, io.EOF
	}
	n, err := w.rtpBuffer.Read(p)
	return n, nil, err
}

// waitingRig is one publisher's stream and the peer it belongs to.
type waitingRig struct {
	t      *testing.T
	clock  *fakeClock
	peer   *Peer
	queue  *rtpBuffer
	remote waitingRemote
}

const waitingSSRC = 7

func newWaitingRig(t *testing.T) *waitingRig {
	t.Helper()
	clock := useFakeClock(t)
	limit := newRTCPStreamCap(logging.NewDefaultLoggerFactory(), joinLogger(uuid.New(), ""))
	queue := limit.buffer(packetio.RTPBufferPacket, waitingSSRC).(*rtpBuffer)
	peer := &Peer{ID: uuid.New(), rtcp: limit, PC: pliTrack(t).publisher.PC}
	return &waitingRig{t: t, clock: clock, peer: peer, queue: queue, remote: waitingRemote{queue}}
}

// arrive puts packets first..last into the buffer, one every interval.
func (w *waitingRig) arrive(first, last int, interval time.Duration, payload func(seq int) []byte) {
	w.t.Helper()
	for seq := first; seq <= last; seq++ {
		raw, err := (&rtp.Packet{Header: rtp.Header{Version: 2, SequenceNumber: uint16(seq), Timestamp: uint32(seq) * 960, SSRC: waitingSSRC}, Payload: payload(seq)}).Marshal()
		if err != nil {
			w.t.Fatal(err)
		}
		if _, err := w.queue.WriteWithAttributes(raw, nil); err != nil {
			w.t.Fatal(err)
		}
		w.clock.advance(interval)
	}
}

// forward lets the forwarding loop go on until the buffer is empty.
func (w *waitingRig) forward(info *TrackInfo, local rtpWriter) {
	w.t.Helper()
	r := &Room{peers: map[uuid.UUID]*Peer{w.peer.ID: w.peer}, trackLocals: map[string]*TrackInfo{}, notifier: &mediaNotifier{}}
	r.forward(w.remote, local, trackKey(w.peer.ID, "track"), info)
}

func (w *waitingRig) sound() *TrackInfo {
	return &TrackInfo{SenderID: w.peer.ID, Kind: webrtc.RTPCodecTypeAudio, Source: SourceAudio, publisher: w.peer, ssrc: waitingSSRC}
}

func opusPayload(int) []byte { return make([]byte, 80) }

type passedOn struct{ seqs []uint16 }

func (p *passedOn) WriteRTP(pkt *rtp.Packet) error {
	p.seqs = append(p.seqs, pkt.SequenceNumber)
	return nil
}

func (p *passedOn) checkRun(t *testing.T, first, last int) {
	t.Helper()
	if len(p.seqs) != last-first+1 || p.seqs[0] != uint16(first) || p.seqs[len(p.seqs)-1] != uint16(last) {
		t.Fatalf("passed on %d packets (%v), want %d to %d", len(p.seqs), p.seqs, first, last)
	}
}

// After the server was held up for 20 seconds the listeners hear the last
// second and then the speaker as they speak, not 20 seconds of old sound. The
// fresh packets are not taken for a flood because they are read all at once.
func TestSoundThatWaitedTooLongIsDroppedOldestFirst(t *testing.T) {
	w := newWaitingRig(t)
	late, rate := metrics.SFUIngressDropped.Sum(0, "late"), metrics.SFUIngressDropped.Sum(0, "rate")
	w.arrive(1, 1000, 20*time.Millisecond, opusPayload)
	out := &passedOn{}
	w.forward(w.sound(), out)
	out.checkRun(t, 951, 1000)
	if got := metrics.SFUIngressDropped.Sum(0, "late") - late; got != 950 {
		t.Errorf("late packets counted: %d, want 950", got)
	}
	if got := metrics.SFUIngressDropped.Sum(0, "rate") - rate; got != 0 {
		t.Errorf("%d packets counted as sent too fast", got)
	}
}

func TestAShortStallLosesNoSound(t *testing.T) {
	for _, stall := range []time.Duration{300 * time.Millisecond, 900 * time.Millisecond} {
		w := newWaitingRig(t)
		n := int(stall / (20 * time.Millisecond))
		w.arrive(1, n, 20*time.Millisecond, opusPayload)
		out := &passedOn{}
		w.forward(w.sound(), out)
		out.checkRun(t, 1, n)
	}
}

// The viewers of a video that waited too long see it go on at the next
// keyframe, in one unbroken stream; nothing between is sent, because without
// the dropped packets it could not be decoded.
func TestVideoThatWaitedTooLongGoesOnAtAKeyframe(t *testing.T) {
	w := newWaitingRig(t)
	rig := newLayerRig(t, "video/VP8", 1)
	info := rig.infos[0]
	info.publisher, info.ssrc = w.peer, waitingSSRC
	_, out := rig.viewer(0)
	w.arrive(1, 250, 20*time.Millisecond, func(seq int) []byte {
		return vp8Payload(true, seq == 1 || seq == 248, uint16(seq), true, 1, 'a')
	})
	rig.key(0, 0) // the viewer sees the picture before the stall
	rig.asked(0)
	w.forward(info, layerWriter{group: rig.group, layer: 0})
	got := out.take()
	checkContinuous(t, got)
	if len(got) != 1+3 {
		t.Fatalf("the viewer got packets %v, want the one before the stall and the last three", seqs(got))
	}
	if !rig.asked(0) {
		t.Error("nobody asked the publisher for a keyframe")
	}
}

func TestAPlainCameraThatWaitedTooLongIsAskedForAKeyframe(t *testing.T) {
	w := newWaitingRig(t)
	info := &TrackInfo{SenderID: w.peer.ID, Kind: webrtc.RTPCodecTypeVideo, Source: SourceCamera, publisher: w.peer, ssrc: waitingSSRC}
	w.arrive(1, 100, 20*time.Millisecond, opusPayload)
	out := &passedOn{}
	w.forward(info, out)
	out.checkRun(t, 91, 100)
	if info.lastPLI.Load() == 0 {
		t.Error("nobody asked the publisher for a keyframe")
	}
}

// How long a packet waited is told once, and a stream that closed is
// forgotten: a member's page may open many.
func TestTheWaitBelongsToOnePacketOfOneStream(t *testing.T) {
	w := newWaitingRig(t)
	w.arrive(1, 3000, time.Millisecond, opusPayload)
	buf := make([]byte, 1500)
	for i := range 3000 {
		if _, err := w.queue.Read(buf); err != nil {
			t.Fatal(err)
		}
		if got, want := w.queue.lastWait(), time.Duration(3000-i)*time.Millisecond; got != want {
			t.Fatalf("packet %d waited %v, want %v", i, got, want)
		}
	}
	if got := w.queue.lastWait(); got != 0 {
		t.Errorf("a packet from elsewhere counts as waiting %v", got)
	}
	if w.peer.mediaQueue(waitingSSRC) != w.queue {
		t.Fatal("the stream's buffer is not known while it is open")
	}
	_ = w.queue.Close()
	if _, err := w.queue.Read(buf); err != io.EOF {
		t.Errorf("reading a closed buffer: %v", err)
	}
	if w.peer.mediaQueue(waitingSSRC) != nil {
		t.Error("the buffer of a closed stream is still kept")
	}
}

// heldListener is a subscriber whose writes hold the forwarding loop up.
type heldListener struct {
	benchBinding
	held    chan struct{}
	arrived atomic.Int64
}

func (h *heldListener) WriteStream() webrtc.TrackLocalWriter { return h }

func (h *heldListener) WriteRTP(_ *rtp.Header, payload []byte) (int, error) {
	<-h.held
	h.arrived.Add(1)
	return len(payload), nil
}

// The same over a real connection: Pion hands the track to the forwarding loop
// in a way that still tells how long its packets waited.
func TestAStallOverARealConnectionIsNotHeardLater(t *testing.T) {
	s, room, speaker, _ := talkWithTwo(t)
	r := s.Room(room)
	var info *TrackInfo
	r.mu.RLock()
	for _, i := range r.trackLocals {
		if i.publisher == speaker.peer {
			info = i
		}
	}
	r.mu.RUnlock()
	listener := &heldListener{benchBinding: benchBinding{id: "held", codec: webrtc.RTPCodecParameters{RTPCodecCapability: info.Track.Codec(), PayloadType: 111}}, held: make(chan struct{})}
	if _, err := info.Track.Bind(listener); err != nil {
		t.Fatal(err)
	}
	late := metrics.SFUIngressDropped.Sum(0, "late")
	time.Sleep(3 * time.Second)
	close(listener.held)
	waitSFUCondition(t, "the old sound is dropped", func() bool { return metrics.SFUIngressDropped.Sum(0, "late")-late > 0 })
	waitSFUCondition(t, "the speaker is heard again", func() bool { return listener.arrived.Load() > 0 })
}
