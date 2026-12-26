package ws

import (
	"time"

	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/metrics"
)

const (
	// maxEventsPerSec caps a connection's ordinary events (typing, speaking,
	// subscriptions, ...).
	maxEventsPerSec = 40
	// maxSignalingPerSec is a separate, larger budget for the events a media
	// connection cannot do without: an answer or ICE candidate dropped by the
	// flood guard would leave the call half negotiated. A browser sends a burst
	// of candidates per negotiation, far below this.
	maxSignalingPerSec = 200
	// maxGroupPerSec and maxGroupBytesPerSec are what one account may send for
	// the media group of its Talk, over all its connections. After each commit a
	// page proves its state and may send a proposal and a heartbeat; the lead of
	// a full Talk makes a few commits a second, of 86 KiB each with their
	// welcome. Most of these messages go to everybody in the Talk.
	maxGroupPerSec      = 30
	maxGroupBytesPerSec = 1 << 20
	// maxFramesPerSec bounds all frames before they are even parsed.
	maxFramesPerSec = maxEventsPerSec + maxSignalingPerSec
)

// signalingEvents are the events counted against maxSignalingPerSec. Their
// payload caps live in payloadCaps.
var signalingEvents = map[string]struct{}{
	events.ClientWebrtcAnswer:    {},
	events.ClientWebrtcCandidate: {},
}

// isGroupEvent reports whether a page sends this to the media group.
func isGroupEvent(eventType string) bool {
	switch eventType {
	case events.ClientMediaProof, events.ClientMediaOffer, events.ClientMediaPropose,
		events.ClientMediaCommit, events.ClientMediaComplain, events.ClientMediaBeat:
		return true
	}
	return false
}

// eventBudget is a connection's per-second flood guard. It is used only by
// the connection's read loop, so it needs no lock.
type eventBudget struct {
	window    time.Time
	frames    int
	events    int
	signaling int
	// weight is what one event counts: 2 for a guest, so they have half of
	// what a member has. 0 is 1.
	weight int
}

// weight is how much one event of c counts in the flood guards.
func (c *Client) weight() int {
	if c.visit != nil {
		return 2
	}
	return 1
}

func (b *eventBudget) roll(now time.Time) {
	if now.Sub(b.window) >= time.Second {
		b.window, b.frames, b.events, b.signaling = now, 0, 0, 0
	}
}

// allowFrame counts a raw frame against the overall cap.
func (b *eventBudget) allowFrame(now time.Time) bool {
	b.roll(now)
	b.frames += max(b.weight, 1)
	if b.frames > maxFramesPerSec {
		countDroppedFrame()
		return false
	}
	return true
}

// countDroppedFrame counts a frame dropped by a flood budget.
func countDroppedFrame() {
	metrics.WSDropped.With("flood_frame").Inc()
}

// countDroppedEvent counts an event dropped by a flood budget: those for the
// media group have a counter of their own.
func countDroppedEvent(eventType string) {
	if isGroupEvent(eventType) {
		metrics.MLSHandshakes.With("rate_limited").Inc()
		return
	}
	metrics.WSDropped.With("flood_event").Inc()
}

// allowEvent counts a parsed event against its category's budget. A payload
// over its type's cap (see payloadCap) is dropped, and still counted.
func (b *eventBudget) allowEvent(eventType string, payloadLen int, now time.Time) bool {
	ok := b.admit(eventType, payloadLen, now)
	if ok {
		metrics.WSEventsReceived.Inc()
	} else {
		countDroppedEvent(eventType)
	}
	return ok
}

func (b *eventBudget) admit(eventType string, payloadLen int, now time.Time) bool {
	b.roll(now)
	if isGroupEvent(eventType) { // counted for the account (see userBudgets)
		return payloadLen <= payloadCap(eventType)
	}
	if _, ok := signalingEvents[eventType]; ok {
		b.signaling += max(b.weight, 1)
		return b.signaling <= maxSignalingPerSec && payloadLen <= payloadCap(eventType)
	}
	b.events += max(b.weight, 1)
	return b.events <= maxEventsPerSec && payloadLen <= payloadCap(eventType)
}
