package sfu

import (
	"errors"
	"io"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/metrics"
	"github.com/pion/interceptor"
	"github.com/pion/logging"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/sdp/v3"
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

// repairStream is a browser's retransmission stream: what the test sends comes
// out of its reader, until it is closed.
type repairStream struct{ packets chan []byte }

func (s repairStream) Read(b []byte, a interceptor.Attributes) (int, interceptor.Attributes, error) {
	raw, ok := <-s.packets
	if !ok {
		return 0, nil, io.EOF
	}
	return copy(b, raw), a, nil
}

const testTransportCCID = 5

// send puts one packet with transport-wide number seq on the stream.
func (s repairStream) send(t *testing.T, seq uint16, payload []byte, padding byte) {
	t.Helper()
	p := &rtp.Packet{Header: rtp.Header{Version: 2, SSRC: 77, SequenceNumber: seq, PayloadType: 97}, Payload: payload}
	ext, err := rtp.TransportCCExtension{TransportSequence: seq}.Marshal()
	if err != nil {
		t.Fatal(err)
	}
	if err := p.SetExtension(testTransportCCID, ext); err != nil {
		t.Fatal(err)
	}
	p.Padding, p.PaddingSize = padding > 0, padding
	raw, err := p.Marshal()
	if err != nil {
		t.Fatal(err)
	}
	s.packets <- raw
}

func repairInfo() *interceptor.StreamInfo {
	return &interceptor.StreamInfo{SSRC: 77, MimeType: webrtc.MimeTypeRTX, RTPHeaderExtensions: []interceptor.RTPHeaderExtension{{ID: testTransportCCID, URI: sdp.TransportCCURI}}}
}

// A browser probes the line with padding on the retransmission streams of video
// lines that carry nothing yet, and Pion reads those only once their media is
// read. Unread probes counted as lost: the browser held its estimate at a few
// hundred kbit/s, and a share started later in the call stuttered for good.
func TestProbesOnALineWithoutMediaCountAsReceived(t *testing.T) {
	mediaEngine := &webrtc.MediaEngine{}
	if err := mediaEngine.RegisterDefaultCodecs(); err != nil {
		t.Fatal(err)
	}
	registry, err := buildInterceptors(mediaEngine, &peerLoad{}, func(string) {}, nil)
	if err != nil {
		t.Fatal(err)
	}
	chain, err := registry.Build("pc")
	if err != nil {
		t.Fatal(err)
	}
	received := make(chan int, 64)
	chain.BindRTCPWriter(interceptor.RTCPWriterFunc(func(pkts []rtcp.Packet, _ interceptor.Attributes) (int, error) {
		for _, pkt := range pkts {
			if fb, ok := pkt.(*rtcp.TransportLayerCC); ok {
				received <- len(fb.RecvDeltas)
			}
		}
		return 0, nil
	}))
	stream := repairStream{packets: make(chan []byte)}
	t.Cleanup(func() { close(stream.packets); _ = chain.Close() })
	// Nobody reads what this returns: the line has no media.
	chain.BindRemoteStream(repairInfo(), stream)

	const probes = 12
	sent := make(chan struct{})
	go func() {
		defer close(sent)
		for seq := range uint16(probes) {
			stream.send(t, seq, nil, 200)
		}
	}()
	select {
	case <-sent:
	case <-time.After(10 * time.Second):
		t.Fatal("the probes are not read")
	}
	for got := 0; got < probes; {
		select {
		case n := <-received:
			got += n
		case <-time.After(10 * time.Second):
			t.Fatalf("the feedback reports %d of %d probes as received", got, probes)
		}
	}
}

func TestReadAheadHandsOnRetransmissionsWithoutThePadding(t *testing.T) {
	made, err := repairReaderFactory{}.NewInterceptor("pc")
	if err != nil {
		t.Fatal(err)
	}
	stream := repairStream{packets: make(chan []byte)}
	reader := made.BindRemoteStream(repairInfo(), stream)
	stream.send(t, 1, nil, 100)
	stream.send(t, 2, []byte{0, 9, 1, 2}, 0)
	stream.packets <- []byte{1, 2, 3} // not RTP
	stream.send(t, 3, []byte{0, 10, 3}, 4)
	close(stream.packets)

	buf := make([]byte, 1500)
	for _, want := range []uint16{2, 3} {
		n, _, err := reader.Read(buf, nil)
		if err != nil {
			t.Fatal(err)
		}
		var p rtp.Packet
		if err := p.Unmarshal(buf[:n]); err != nil || p.SequenceNumber != want {
			t.Fatalf("got packet %d (%v), want %d", p.SequenceNumber, err, want)
		}
	}
	if _, _, err := reader.Read(buf, nil); !errors.Is(err, io.EOF) {
		t.Fatalf("after the stream closed: %v, want EOF", err)
	}
}

// Media is left to Pion, and a member cannot make the SFU read any number of
// streams ahead: past the bound a stream is read by Pion alone.
func TestReadAheadIsBoundedPerConnection(t *testing.T) {
	made, err := repairReaderFactory{}.NewInterceptor("pc")
	if err != nil {
		t.Fatal(err)
	}
	r := made.(*repairReader)
	r.BindRemoteStream(&interceptor.StreamInfo{MimeType: webrtc.MimeTypeVP8}, repairStream{})
	if got := r.readers.Load(); got != 0 {
		t.Fatalf("%d media streams read ahead, want none", got)
	}
	var streams []repairStream
	for range maxRepairReaders + 5 {
		s := repairStream{packets: make(chan []byte)}
		streams = append(streams, s)
		r.BindRemoteStream(repairInfo(), s)
	}
	if got := r.readers.Load(); got != maxRepairReaders {
		t.Fatalf("%d streams read ahead, want %d", got, maxRepairReaders)
	}
	for _, s := range streams {
		close(s.packets)
	}
	waitSFUCondition(t, "the readers to end with their streams", func() bool { return r.readers.Load() == 0 })
}
