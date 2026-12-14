package main

import (
	"testing"
	"time"

	"github.com/pion/rtp"
)

func TestTransitRoundTrip(t *testing.T) {
	old := transitOn
	transitOn = true
	defer func() { transitOn = old }()
	p := &rtp.Packet{Header: rtp.Header{Version: 2, SequenceNumber: 7}, Payload: make([]byte, 100)}
	sent := time.Now()
	stampTransit(p, sent)
	raw, err := p.Marshal()
	if err != nil {
		t.Fatal(err)
	}
	before := transit.n.Load()
	observeTransit(raw, sent.Add(3*time.Millisecond))
	if transit.n.Load() != before+1 {
		t.Fatal("a stamped packet was not counted")
	}
	observeTransit(func() []byte {
		q := &rtp.Packet{Header: rtp.Header{Version: 2}, Payload: make([]byte, 100)}
		b, _ := q.Marshal()
		return b
	}(), sent)
	if transit.n.Load() != before+1 {
		t.Fatal("an unstamped packet was counted")
	}
}

func TestTransitSummary(t *testing.T) {
	var h transitHist
	if h.summary() != nil {
		t.Fatal("empty histogram has a summary")
	}
	for range 90 {
		h.add(2 * time.Millisecond)
	}
	for range 10 {
		h.add(40 * time.Millisecond)
	}
	s := h.summary()
	if s.Samples != 100 || s.P50Ms < 2 || s.P50Ms > 2.2 || s.P99Ms < 40 || s.P99Ms > 40.2 {
		t.Fatalf("summary %+v", s)
	}
}
