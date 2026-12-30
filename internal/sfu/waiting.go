package sfu

import (
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/metrics"
	"github.com/mnema-xyz/talk/v4/internal/safego"
	"github.com/pion/interceptor"
	"github.com/pion/rtp"
	"github.com/pion/transport/v5/packetio"
	"github.com/pion/webrtc/v4"
)

// A publisher's packets wait in the buffer of their stream until its
// forwarding loop has handed the one before to every subscriber. When that
// takes longer than the packets take to arrive (a CPU that is held up or too
// slow for the Talk), they queue: the buffer holds about 100 seconds of sound,
// and what comes out late stays late, because the loop is never faster than
// the sender for long. Sound more than 30 seconds late cannot even be opened
// any more, the keys it was sealed with are gone. So a packet that waited
// longer than these bounds is not forwarded.
const (
	// maxAudioWait is far above what a listener's jitter buffer evens out, so a
	// short stall loses nothing.
	maxAudioWait = time.Second
	// maxVideoWait is longer: dropped video costs every viewer the picture
	// until the next keyframe.
	maxVideoWait = 1500 * time.Millisecond
	// videoCaughtUp ends dropping video: without the packets before it nothing
	// decodes until a keyframe, so the rest of the queue goes as well.
	videoCaughtUp = 200 * time.Millisecond
)

// lateGate decides for one track's forwarding loop which packets waited too
// long to be of use.
type lateGate struct {
	bound, caughtUp time.Duration
	dropping        bool
}

func newLateGate(kind webrtc.RTPCodecType) *lateGate {
	if kind == webrtc.RTPCodecTypeVideo {
		return &lateGate{bound: maxVideoWait, caughtUp: videoCaughtUp}
	}
	return &lateGate{bound: maxAudioWait, caughtUp: maxAudioWait}
}

// refuses reports whether a packet that waited this long is to be dropped.
func (g *lateGate) refuses(waited time.Duration) bool {
	if g.dropping {
		g.dropping = waited > g.caughtUp
	} else {
		g.dropping = waited > g.bound
	}
	return g.dropping
}

// droppedLate counts a packet refused by the late gate and, for video, has the
// picture start again at a keyframe.
func (t *TrackInfo) droppedLate() {
	metrics.SFUIngressDropped.With("late").Inc()
	switch {
	case t.Kind != webrtc.RTPCodecTypeVideo:
	case t.group != nil && t.group.kind != codecOther:
		t.group.interrupted(t.layer)
	default:
		t.requestKeyframe()
	}
}

// interrupted makes the viewers of layer idx wait for its next keyframe, which
// the first packet after the gap asks for.
func (g *layerGroup) interrupted(idx int) {
	list := g.snapshot.Load()
	if list == nil {
		return
	}
	for _, vt := range *list {
		vt.layerGone(idx)
	}
}

// rtpBuffer is the buffer of an SRTP stream. Pion drops a packet that does not
// fit without a word (srtp's ReadStreamSRTP ignores ErrFull); this counts it,
// as reason "buffer": the track's reader fell behind its publisher. It also
// knows how long the packet read last had waited; Pion's track does not pass
// on the attributes of a packet, so the reader asks (lastWait).
type rtpBuffer struct {
	attrBuffer
	mu sync.Mutex
	// arrived are the arrival times (steadyNanos) of the packets in the buffer,
	// the oldest at next. The buffer's own limit bounds them.
	arrived []int64
	next    int
	waited  time.Duration
	closed  func()
}

func (b *rtpBuffer) Write(p []byte) (int, error) { return b.WriteWithAttributes(p, nil) }

func (b *rtpBuffer) WriteWithAttributes(p []byte, a packetio.Attributes) (int, error) {
	// Under one hold with the write, or the reader could look for the arrival
	// time of a packet before it is there.
	b.mu.Lock()
	defer b.mu.Unlock()
	n, err := countFull(b.Buffer.Write(p, a))
	if err == nil {
		b.arrived = append(b.arrived, steadyNanos(layerNow()))
	}
	return n, err
}

func (b *rtpBuffer) Read(p []byte) (int, error) {
	n, _, err := b.ReadWithAttributes(p, nil)
	return n, err
}

func (b *rtpBuffer) ReadWithAttributes(p []byte, a packetio.Attributes) (int, packetio.Attributes, error) {
	n, a, err := b.Buffer.Read(p, a)
	if err == nil || errors.Is(err, io.ErrShortBuffer) {
		b.noteRead()
	}
	return n, a, err
}

// noteRead takes the arrival time of the packet just read off the list.
func (b *rtpBuffer) noteRead() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.next >= len(b.arrived) {
		return
	}
	b.waited = time.Duration(steadyNanos(layerNow()) - b.arrived[b.next])
	b.next++
	if b.next == len(b.arrived) {
		b.arrived, b.next = b.arrived[:0], 0
	} else if b.next >= 1024 && b.next*2 >= len(b.arrived) {
		b.arrived, b.next = b.arrived[:copy(b.arrived, b.arrived[b.next:])], 0
	}
}

// lastWait is how long the packet read last had waited, once: a retransmission,
// which the track reads from elsewhere, counts as just arrived.
func (b *rtpBuffer) lastWait() time.Duration {
	if b == nil {
		return 0
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	waited := b.waited
	b.waited = 0
	return waited
}

func (b *rtpBuffer) Close() error {
	if b.closed != nil {
		b.closed()
	}
	return b.attrBuffer.Close()
}

// keepMedia makes the buffer of an RTP stream known until it closes.
func (c *rtcpStreamCap) keepMedia(ssrc uint32, b *rtpBuffer) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.media[ssrc] = b
	b.closed = func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.media[ssrc] == b {
			delete(c.media, ssrc)
		}
	}
}

// mediaQueue is the buffer the member's stream ssrc is read from, or nil.
func (p *Peer) mediaQueue(ssrc uint32) *rtpBuffer {
	if p == nil || p.rtcp == nil {
		return nil
	}
	p.rtcp.mu.Lock()
	defer p.rtcp.mu.Unlock()
	return p.rtcp.media[ssrc]
}

// A browser finds out how much its line carries by sending padding on the
// retransmission streams of its video lines, also on lines that carry no
// picture yet, and by reading in the transport-wide feedback which of it
// arrived. That feedback only knows packets somebody read. Pion reads the
// retransmissions of a line once its media is read, or from the start when no
// BufferFactory is set, and the SFU sets one (srtpBuffer): every probe sent
// before a share began then counted as lost. The browser took a perfect line
// for one that loses most of what it is given, kept its estimate at a few
// hundred kbit/s and stopped probing, and a share started after a minute of
// talking stayed a slideshow. So the SFU reads these streams from the start.
const (
	// maxRepairReaders bounds the streams read ahead per connection: an honest
	// client has one for each of its six video lines.
	maxRepairReaders = 16
	// repairQueue is how many retransmissions wait for Pion to take them, as
	// many as Pion's own queue behind it holds.
	repairQueue = 50
)

// repairReaderFactory adds a repairReader to every connection, around the
// interceptor that writes the feedback.
type repairReaderFactory struct {
	// drop and names are those of viewerGuardFactory.
	drop  func(connID string)
	names *connNames
}

func (f repairReaderFactory) NewInterceptor(connID string) (interceptor.Interceptor, error) {
	return &repairReader{connID: connID, drop: f.drop, names: f.names}, nil
}

type repairReader struct {
	interceptor.NoOp
	connID string
	drop   func(connID string)
	names  *connNames
	// readers counts the streams being read ahead.
	readers atomic.Int32
}

// BindRemoteStream reads a retransmission stream from now until it closes and
// hands Pion what is a retransmission; padding has done its work once read.
func (r *repairReader) BindRemoteStream(info *interceptor.StreamInfo, reader interceptor.RTPReader) interceptor.RTPReader {
	if info.MimeType != webrtc.MimeTypeRTX {
		return reader
	}
	if r.readers.Add(1) > maxRepairReaders {
		r.readers.Add(-1)
		return reader
	}
	queue := make(chan []byte, repairQueue)
	safego.GoConn(r.names.of(r.connID), "sfu_repair_read", func() { r.drop(r.connID) }, func() {
		defer r.readers.Add(-1)
		defer close(queue)
		readRepairs(reader, queue)
	})
	return interceptor.RTPReaderFunc(func(b []byte, _ interceptor.Attributes) (int, interceptor.Attributes, error) {
		packet, ok := <-queue
		if !ok {
			return 0, nil, io.EOF
		}
		return copy(b, packet), nil, nil
	})
}

// readRepairs empties a retransmission stream into queue until it closes. A
// retransmission that finds the queue full is dropped, as Pion drops it.
func readRepairs(reader interceptor.RTPReader, queue chan<- []byte) {
	buf := make([]byte, 1500)
	for {
		n, _, err := reader.Read(buf, nil)
		if err != nil {
			return
		}
		if isPadding(buf[:n]) {
			continue
		}
		select {
		case queue <- append([]byte(nil), buf[:n]...):
		default:
		}
	}
}

// isPadding reports whether a packet of a retransmission stream repairs
// nothing: a repair starts with the two bytes of the number it stands for.
func isPadding(raw []byte) bool {
	var header rtp.Header
	start, err := header.Unmarshal(raw)
	if err != nil {
		return true
	}
	payload := len(raw) - start
	if header.Padding && payload > 0 {
		payload -= int(raw[len(raw)-1])
	}
	return payload < 2
}
