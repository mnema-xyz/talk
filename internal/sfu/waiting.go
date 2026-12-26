package sfu

import (
	"errors"
	"io"
	"sync"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/metrics"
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
