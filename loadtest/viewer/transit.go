package main

import (
	"encoding/binary"
	"fmt"
	"sync/atomic"
	"time"

	"github.com/pion/rtp"
)

// Transit delay through the SFU. With TRANSIT_STAMP=1 every video packet a
// headless publisher writes carries the moment it was written, in bytes of its
// random payload (behind the VP8 descriptor and the frame tag, which the SFU
// reads). Every viewer that reads a video packet with the mark adds the time
// since then to one histogram. The publishers and the viewers run in this
// process, so one clock measures it: the figure is the time a packet needs from
// the publisher's write through the SFU to the viewer's read, plus the
// generator's own queueing. It is not the glass-to-glass delay of a real share
// (no capture, encoder, decoder, jitter buffer or network), and it is
// meaningless when the server runs on another machine (different clocks), so
// use it with the generator on the server's host.

const (
	transitMagic   = 0x4c545453 // "LTTS"
	transitOffset  = 2          // after the descriptor byte and the frame tag byte
	transitLen     = 12         // magic (4) + UnixNano (8)
	transitStepNs  = 100_000    // histogram bucket: 0.1 ms
	transitBuckets = 20_000     // up to 2 s; longer delays land in the last bucket
)

var transitOn = envInt("TRANSIT_STAMP", 0) == 1

type transitHist struct {
	n       atomic.Int64
	buckets [transitBuckets + 1]atomic.Int64
}

var transit transitHist

// stampTransit marks a video packet with the time it is written.
func stampTransit(p *rtp.Packet, now time.Time) {
	if !transitOn || len(p.Payload) < transitOffset+transitLen {
		return
	}
	binary.BigEndian.PutUint32(p.Payload[transitOffset:], transitMagic)
	binary.BigEndian.PutUint64(p.Payload[transitOffset+4:], uint64(now.UnixNano()))
}

// observeTransit reads the mark of a received RTP packet, if there is one.
func observeTransit(raw []byte, now time.Time) {
	if !transitOn {
		return
	}
	var h rtp.Header
	hs, err := h.Unmarshal(raw)
	if err != nil || len(raw) < hs+transitOffset+transitLen {
		return
	}
	pl := raw[hs+transitOffset:]
	if binary.BigEndian.Uint32(pl) != transitMagic {
		return
	}
	transit.add(time.Duration(now.UnixNano() - int64(binary.BigEndian.Uint64(pl[4:]))))
}

func (t *transitHist) add(d time.Duration) {
	i := int(max(d, 0) / transitStepNs)
	t.buckets[min(i, transitBuckets)].Add(1)
	t.n.Add(1)
}

// transitSummary is the delay distribution in milliseconds.
type transitSummary struct {
	Samples int64   `json:"samples"`
	P50Ms   float64 `json:"p50_ms"`
	P95Ms   float64 `json:"p95_ms"`
	P99Ms   float64 `json:"p99_ms"`
	MaxMs   float64 `json:"max_ms"`
}

func (s *transitSummary) line() string {
	return fmt.Sprintf("transit      %d video packets through the SFU, publisher write to viewer read: p50 %.1f ms, p95 %.1f ms, p99 %.1f ms, max %.1f ms (same host and clock; not glass to glass)",
		s.Samples, s.P50Ms, s.P95Ms, s.P99Ms, s.MaxMs)
}

// summary returns nil when nothing was measured.
func (t *transitHist) summary() *transitSummary {
	total := t.n.Load()
	if total == 0 {
		return nil
	}
	s := &transitSummary{Samples: total}
	want := []float64{0.50, 0.95, 0.99}
	out := []*float64{&s.P50Ms, &s.P95Ms, &s.P99Ms}
	var seen int64
	k := 0
	for i := range t.buckets {
		c := t.buckets[i].Load()
		if c == 0 {
			continue
		}
		seen += c
		// The upper edge of the bucket, so a figure is never optimistic.
		ms := float64(i+1) * transitStepNs / 1e6
		for k < len(want) && float64(seen) >= want[k]*float64(total) {
			*out[k] = ms
			k++
		}
		s.MaxMs = ms
	}
	return s
}
