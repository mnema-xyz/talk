package sfu

import (
	"time"

	"github.com/pion/rtcp"
)

// noLossSample is the loss a report carries when it has no new loss
// measurement (see lossWindow); the adapter then judges the other signals only.
const noLossSample = -1.0

const (
	// lossWindowEvery is the shortest stretch a loss measurement covers.
	lossWindowEvery = time.Second
	// lossWindowPackets is the fewest packets a loss measurement covers.
	lossWindowPackets = 30
)

// lossWindow measures a viewer's loss over a stretch of at least
// lossWindowEvery and lossWindowPackets packets from the cumulative counters of
// its receiver reports. Browsers send a report with nearly every feedback
// packet, about every 60 ms, and its fraction lost covers only the packets
// since the last one: one lost packet in a window of five reads 20 percent, so
// a link with 0.5 percent random loss looked "severe" again and again and a
// viewer was held on the worst layer. Counting over a second reads the loss
// the link has.
type lossWindow struct {
	started   bool
	at        time.Time
	lost, top uint32
}

// add takes a reception report of the viewer's stream and returns the loss of
// the window when one has just been completed, else noLossSample.
func (w *lossWindow) add(now time.Time, r rtcp.ReceptionReport) float64 {
	if !w.started {
		w.started, w.at, w.lost, w.top = true, now, r.TotalLost, r.LastSequenceNumber
		return noLossSample
	}
	expected := r.LastSequenceNumber - w.top
	if expected > 1<<30 {
		// The highest number went backwards (the sender's counter restarted): measure from here.
		w.at, w.lost, w.top = now, r.TotalLost, r.LastSequenceNumber
		return noLossSample
	}
	if now.Sub(w.at) < lossWindowEvery || expected < lossWindowPackets {
		return noLossSample
	}
	// The cumulative count is 24 bits wide and signed: a repaired packet takes one off.
	lost := int32((r.TotalLost-w.lost)<<8) >> 8
	w.at, w.lost, w.top = now, r.TotalLost, r.LastSequenceNumber
	return min(max(float64(lost), 0)/float64(expected), 1)
}

// receiverReportOf extracts what the adapter needs from a viewer's receiver
// report for the stream with the given SSRC: the loss fraction and the round
// trip time (zero when it cannot be told). ok is false when the report says
// nothing about that stream.
func receiverReportOf(rr *rtcp.ReceiverReport, ssrc uint32, now time.Time) (loss float64, rtt time.Duration, ok bool) {
	for _, r := range rr.Reports {
		if r.SSRC != ssrc {
			continue
		}
		loss = float64(r.FractionLost) / 256
		if r.LastSenderReport != 0 {
			// Both are in 1/65536 seconds, on the 32 middle bits of the NTP time.
			elapsed := ntpMiddle32(now) - r.LastSenderReport - r.Delay
			// A wrapped or implausible value (a clock step, a stale report) is no measurement.
			if secs := time.Duration(elapsed) * time.Second / 65536; elapsed < 1<<31 && secs < 10*time.Second {
				rtt = secs
			}
		}
		return loss, rtt, true
	}
	return 0, 0, false
}

// ntpMiddle32 is the middle 32 bits of the NTP timestamp of t, the unit of
// the LSR and DLSR fields of a report block.
func ntpMiddle32(t time.Time) uint32 {
	const ntpEpochOffset = 2208988800 // seconds between 1900 and 1970
	secs := uint64(t.Unix()) + ntpEpochOffset
	frac := uint64(t.Nanosecond()) << 32 / 1_000_000_000
	return uint32((secs<<32 | frac) >> 16)
}

type adaptSignals struct {
	now    time.Time
	loss   float64
	sample bool          // loss is a new measurement
	span   time.Duration // how long the loss window was
	rise   bool
	narrow bool
	recent int
}

// windowSpan is how long the loss window that ends with this report was. Windows
// follow each other without a gap (lossWindow), so it began where the last ended.
func (a *adapter) windowSpan(now time.Time, sample bool) time.Duration {
	if !sample {
		return 0
	}
	span := now.Sub(a.windowAt)
	a.windowAt = now
	return span
}

// streakGap is the longest time after the last bad window in which another one
// still makes a streak. A window ends once it has lossWindowPackets packets,
// which takes a quiet share longer than adaptStreakGap: with a fixed limit its
// windows never counted together and steady loss never moved the viewer. So the
// limit is twice the length of that window; beyond it, or beyond
// adaptStreakGapMax, the viewer was silent in between and starts over.
func (a *adapter) streakGap() time.Duration {
	return max(adaptStreakGap, min(2*a.highSpan, adaptStreakGapMax))
}

// updateLossStreak counts the bad windows that follow each other closely; a
// window after a long silence starts a new streak.
func (a *adapter) updateLossStreak(now time.Time, loss float64, span time.Duration) (severe bool) {
	switch {
	case loss < adaptLossHigh:
		a.highStreak = 0
	case a.highStreak > 0 && now.Sub(a.highAt) <= a.streakGap():
		a.highStreak++
	default:
		a.highStreak = 1
	}
	if a.highStreak > 0 {
		a.highAt, a.highSpan = now, span
	}
	return loss >= adaptLossSevere
}

func (a *adapter) hasTrouble(s adaptSignals) bool {
	severe := false
	if s.sample {
		severe = a.updateLossStreak(s.now, s.loss, s.span)
	}
	switch {
	case severe, a.highStreak >= 2:
		return true
	case s.rise, a.flooded:
		return true
	case s.recent >= adaptPLIs, s.narrow:
		return true
	default:
		return false
	}
}

// recordRTT adds a sample and returns how far it is above the lowest recent
// one; known is false without a sample and until there are enough of them.
func (a *adapter) recordRTT(rtt time.Duration) (excess time.Duration, known bool) {
	if rtt <= 0 {
		return 0, false
	}
	a.rtts[a.nRTT%adaptRTTSamples] = rtt
	a.nRTT++
	if a.nRTT < adaptMinRTTSamples {
		return 0, false
	}
	count := min(a.nRTT, adaptRTTSamples)
	lowest := a.rtts[0]
	for _, v := range a.rtts[:count] {
		lowest = min(lowest, v)
	}
	return rtt - lowest, true
}
