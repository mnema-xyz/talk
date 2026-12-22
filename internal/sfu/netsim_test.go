package sfu

import (
	"fmt"
	"math/rand/v2"
	"runtime"
	"sort"
	"testing"
	"time"

	"github.com/pion/rtp"
)

// A deterministic network simulation of one layered share watched by many
// viewers over bad links: loss, jitter and reordering, a link that drops and
// recovers, and a publisher that stops without a word. It drives the real
// viewerTrack and adapter on the fake clock and reports what each viewer
// lived through (frozen time, layer changes, keyframe requests).

type simLink struct {
	capacity func(at time.Duration) float64 // bits per second
	loss     float64
	jitter   time.Duration
}

func steady(bps float64) func(time.Duration) float64 {
	return func(time.Duration) float64 { return bps }
}

type simPacket struct {
	arrive time.Time
	pkt    rtp.Packet
}

type simViewer struct {
	name  string
	pref  int
	link  simLink
	vt    *viewerTrack
	out   *sunk
	rng   *rand.Rand
	queue []simPacket
	busy  time.Time // the link is busy serialising until
	// receiver state
	haveBase             bool
	highest              uint16
	expected, received   int
	broken               bool
	brokenSince, lastPLI time.Time
	lastRecv             time.Time
	sentBytes            int
	// results
	frozen, longestFreeze time.Duration
	freezeStart           time.Time
	layerAt               []int
	plis                  int
	dups                  int
	// what the SFU handed the viewer, before the link: numbering must stay one stream
	sunkAny                            bool
	sunkSeq                            uint16
	sunkTS                             uint32
	seqJumps, seqBack, tsBack, layerSw int
	seenExt                            map[int64]bool
	ext                                int64
}

type late struct {
	at      time.Time
	layer   int
	seq     uint16
	ts      uint32
	payload []byte
}

type simPub struct {
	uplinkLoss float64 // lost between the publisher and the SFU
	repaired   float64 // share of those the SFU gets back (its NACK) 80 ms later
	rng        *rand.Rand
	pending    []late
	asked      [3]int64
	seq        [3]uint16
	pic        [3]uint16
	frame      int
}

const (
	simStep    = 20 * time.Millisecond
	simFrameEv = 33 * time.Millisecond
)

var simRates = [3]float64{4e6, 1.5e6, 0.5e6}

func (p *simPub) emit(rig *layerRig, now time.Time, dead bool) {
	keep := p.pending[:0]
	for _, r := range p.pending {
		if r.at.After(now) {
			keep = append(keep, r)
		} else {
			rig.pkt(r.layer, r.seq, r.ts, r.payload)
		}
	}
	p.pending = keep
	if dead {
		return
	}
	for l := 0; l < 3; l++ {
		bytes := int(simRates[l] / 8 / 30)
		key := p.frame%90 == 0
		if ask := rig.infos[l].lastPLI.Load(); ask != p.asked[l] { // the encoder answers a keyframe request
			p.asked[l], key = ask, true
		}
		if key {
			bytes *= 5
		}
		n := max(1, (bytes+999)/1000)
		ts := uint32(p.frame) * 3000
		for i := 0; i < n; i++ {
			body := make([]byte, 900)
			payload := vp8Payload(i == 0, key, p.pic[l], true, 1, body...)
			if p.uplinkLoss > 0 && p.rng.Float64() < p.uplinkLoss {
				if p.rng.Float64() < p.repaired {
					p.pending = append(p.pending, late{now.Add(80 * time.Millisecond), l, p.seq[l], ts, payload})
				}
			} else {
				rig.pkt(l, p.seq[l], ts, payload)
			}
			p.seq[l]++
		}
		p.pic[l]++
	}
	p.frame++
}

func (v *simViewer) receive(now time.Time, start time.Time) {
	tail := v.out.take()
	elapsed := now.Sub(start)
	for _, p := range tail {
		if v.sunkAny {
			switch d := int16(p.SequenceNumber - v.sunkSeq); {
			case d == 0 || d < 0:
				v.seqBack++
			case d > 1:
				v.seqJumps++
			}
			if tsNewer(v.sunkTS, p.Timestamp) {
				v.tsBack++
			}
		}
		v.sunkAny, v.sunkSeq, v.sunkTS = true, p.SequenceNumber, p.Timestamp
		v.sentBytes += len(p.Payload) + 12
		if v.rng.Float64() < v.link.loss {
			continue
		}
		cap := v.link.capacity(elapsed)
		if cap <= 0 {
			continue
		}
		if v.busy.Before(now) {
			v.busy = now
		}
		if v.busy.Sub(now) > 250*time.Millisecond { // queue overflow: tail drop
			continue
		}
		v.busy = v.busy.Add(time.Duration(float64(len(p.Payload)+12) * 8 / cap * float64(time.Second)))
		delay := 30*time.Millisecond + time.Duration(v.rng.Float64()*float64(v.link.jitter))
		v.queue = append(v.queue, simPacket{arrive: v.busy.Add(delay), pkt: p})
	}
	sort.SliceStable(v.queue, func(i, j int) bool { return v.queue[i].arrive.Before(v.queue[j].arrive) })
	for len(v.queue) > 0 && !v.queue[0].arrive.After(now) {
		v.onArrival(now, v.queue[0].pkt)
		v.queue = v.queue[1:]
	}
}

func (v *simViewer) onArrival(now time.Time, p rtp.Packet) {
	// Extended sequence number: a wrap of the 16 bits is no duplicate.
	if !v.haveBase {
		v.ext = int64(p.SequenceNumber)
	}
	key := v.ext + int64(int16(p.SequenceNumber-v.highest))
	if !v.haveBase {
		key = v.ext
	}
	if v.seenExt[key] {
		v.dups++
	}
	v.seenExt[key] = true
	delete(v.seenExt, key-4096)
	v.lastRecv = now
	v.received++
	if !v.haveBase {
		v.haveBase, v.highest, v.expected = true, p.SequenceNumber, 1
	} else if seqNewer(p.SequenceNumber, v.highest) {
		gap := int(uint16(p.SequenceNumber - v.highest))
		v.expected += gap
		if gap > 1 && v.rng.Float64() > 0.97 { // 97 % of gaps are repaired by a NACK in time (one round trip of 60 ms)
			v.markBroken(now)
		}
		v.ext += int64(gap)
		v.highest = p.SequenceNumber
	}
	if d, ok := parseVP8(p.Payload); ok && d.key && d.start && v.broken {
		v.broken = false
		v.endFreeze(now)
	}
}

func (v *simViewer) markBroken(now time.Time) {
	if !v.broken {
		v.broken, v.brokenSince = true, now
		v.freezeStart = now
	}
}

func (v *simViewer) endFreeze(now time.Time) {
	if v.freezeStart.IsZero() {
		return
	}
	d := now.Sub(v.freezeStart)
	v.frozen += d
	v.longestFreeze = max(v.longestFreeze, d)
	v.freezeStart = time.Time{}
}

func (v *simViewer) tick(now time.Time) {
	if v.broken && now.Sub(v.brokenSince) > 300*time.Millisecond && now.Sub(v.lastPLI) > time.Second {
		v.lastPLI = now
		v.plis++
		v.vt.viewerKeyframe()
	}
	if !v.broken && !v.lastRecv.IsZero() && now.Sub(v.lastRecv) > 500*time.Millisecond && v.freezeStart.IsZero() {
		v.freezeStart = v.lastRecv
	}
	if !v.freezeStart.IsZero() && !v.broken && now.Sub(v.lastRecv) <= 100*time.Millisecond {
		v.endFreeze(now)
	}
}

func (v *simViewer) report(now time.Time, start time.Time) {
	loss := 0.0
	if v.expected > 0 {
		loss = max(0, float64(v.expected-v.received)) / float64(v.expected)
	}
	cap := v.link.capacity(now.Sub(start))
	rate := float64(v.sentBytes) * 8
	est := min(cap, max(1.5*rate, 300_000))
	if rate > cap*0.95 {
		est = cap
	}
	rtt := 60*time.Millisecond + time.Duration(v.busy.Sub(now).Seconds()*float64(time.Second))
	v.expected, v.received, v.sentBytes = 0, 0, 0
	v.vt.observeReportWithBandwidth(loss, rtt, int(est))
}

type simResult struct {
	viewers    []*simViewer
	pliPerSec  [3]float64
	goroutines int
}

func runSim(t *testing.T, seed uint64, dur time.Duration, links []simLink, prefs []int, pubDead func(time.Duration) bool, uplink ...float64) simResult {
	clock := useFakeClock(t)
	rig := newLayerRig(t, "video/VP8", 3)
	start := layerNow()
	// The rig's notices go to small channels; nobody here reads them, so drain them.
	done := make(chan struct{})
	go func() {
		for {
			select {
			case <-rig.qual:
			case <-rig.wanted:
			case <-done:
				return
			}
		}
	}()
	t.Cleanup(func() { close(done) })
	var vs []*simViewer
	for i, l := range links {
		vt, out := rig.viewer(prefs[i])
		vs = append(vs, &simViewer{name: fmt.Sprintf("v%02d", i), pref: prefs[i], link: l, vt: vt, out: out, rng: rand.New(rand.NewPCG(seed, uint64(i))), seenExt: map[int64]bool{}})
	}
	pub := &simPub{rng: rand.New(rand.NewPCG(seed, 99))}
	if len(uplink) > 0 {
		pub.uplinkLoss, pub.repaired = uplink[0], 0.9
	}
	var nextFrame, nextReport time.Duration
	var plis [3]int
	lastPLI := [3]int64{}
	for at := time.Duration(0); at < dur; at += simStep {
		clock.advance(simStep)
		now := layerNow()
		for nextFrame <= at {
			pub.emit(rig, now, pubDead != nil && pubDead(at))
			nextFrame += simFrameEv
		}
		for _, v := range vs {
			v.receive(now, start)
			v.tick(now)
		}
		if at >= nextReport {
			nextReport += time.Second
			for _, v := range vs {
				v.report(now, start)
				v.layerAt = append(v.layerAt, v.vt.state().Layer)
			}
		}
		for l := 0; l < 3; l++ {
			if p := rig.infos[l].lastPLI.Load(); p != lastPLI[l] {
				lastPLI[l] = p
				plis[l]++
			}
		}
	}
	res := simResult{viewers: vs}
	for l := range plis {
		res.pliPerSec[l] = float64(plis[l]) / dur.Seconds()
	}
	return res
}

func (r simResult) log(t *testing.T) {
	for _, v := range r.viewers {
		v.endFreeze(layerNow())
		t.Logf("%s pref=%2d frozen=%6.1fs longest=%5.1fs viewerPLIs=%3d dups=%d seqBack=%d seqJumps=%d tsBack=%d layers/s=%v", v.name, v.pref, v.frozen.Seconds(), v.longestFreeze.Seconds(), v.plis, v.dups, v.seqBack, v.seqJumps, v.tsBack, compact(v.layerAt))
	}
	t.Logf("publisher keyframe requests per second per layer: %.2f %.2f %.2f", r.pliPerSec[0], r.pliPerSec[1], r.pliPerSec[2])
}

// numbering fails the test when a viewer's stream was not one continuous stream:
// the SFU alone numbers it, so only a lost uplink packet may leave a gap.
func (r simResult) numbering(t *testing.T) {
	t.Helper()
	for _, v := range r.viewers {
		if v.seqBack != 0 || v.seqJumps != 0 || v.tsBack != 0 || v.dups != 0 {
			t.Errorf("%s: sequence numbers back %d, jumps %d, timestamps back %d, duplicates %d", v.name, v.seqBack, v.seqJumps, v.tsBack, v.dups)
		}
	}
}

func compact(l []int) string {
	s, last, n := "", -99, 0
	flush := func() {
		if n > 0 {
			s += fmt.Sprintf("%d×%d ", last, n)
		}
	}
	for _, x := range l {
		if x != last {
			flush()
			last, n = x, 0
		}
		n++
	}
	flush()
	return s
}

func TestNetSimMixedViewers(t *testing.T) {
	var links []simLink
	var prefs []int
	add := func(n, pref int, l simLink) {
		for i := 0; i < n; i++ {
			links = append(links, l)
			prefs = append(prefs, pref)
		}
	}
	add(4, -1, simLink{capacity: steady(20e6)})                                             // clean
	add(3, -1, simLink{capacity: steady(20e6), loss: 0.01, jitter: 40 * time.Millisecond})  // 1 %
	add(3, -1, simLink{capacity: steady(20e6), loss: 0.05, jitter: 100 * time.Millisecond}) // 5 %
	add(2, -1, simLink{capacity: steady(20e6), loss: 0.15, jitter: 300 * time.Millisecond}) // 15 %, 300 ms jitter
	step := func(at time.Duration) float64 {                                                // 6 Mbit/s, 0.6 Mbit/s from 30 s to 70 s, then back
		if at >= 30*time.Second && at < 70*time.Second {
			return 0.6e6
		}
		return 6e6
	}
	add(4, -1, simLink{capacity: step})
	add(2, 0, simLink{capacity: steady(20e6), loss: 0.03}) // fixed best layer, 3 % loss
	add(2, 2, simLink{capacity: steady(1e6)})              // fixed lowest layer, small link
	res := runSim(t, 1, 120*time.Second, links, prefs, nil)
	res.log(t)
	res.numbering(t)
	for _, v := range res.viewers[:4] {
		if v.frozen != 0 {
			t.Errorf("%s: a clean link froze for %v", v.name, v.frozen)
		}
	}
	// A link that comes back from 0.6 to 6 Mbit/s at 70 s is back on the best layer within 40 s.
	for _, v := range res.viewers[12:16] {
		if v.layerAt[110] != 0 {
			t.Errorf("%s: still on layer %d 40 s after the link recovered", v.name, v.layerAt[110])
		}
	}
}

func TestNetSimPublisherVanishes(t *testing.T) {
	links := []simLink{{capacity: steady(20e6)}, {capacity: steady(20e6), loss: 0.05, jitter: 100 * time.Millisecond}, {capacity: steady(1.2e6)}}
	prefs := []int{-1, -1, -1}
	res := runSim(t, 2, 90*time.Second, links, prefs, func(at time.Duration) bool { return at >= 30*time.Second && at < 45*time.Second })
	res.log(t)
}

// The publisher's own uplink loses packets: every viewer sees the same gaps
// whatever its link, though a lower layer is on the same bad uplink.
func TestNetSimUplinkLoss(t *testing.T) {
	links := []simLink{{capacity: steady(20e6)}, {capacity: steady(20e6)}, {capacity: steady(20e6)}, {capacity: steady(20e6)}}
	for _, loss := range []float64{0.01, 0.03} {
		t.Logf("uplink loss %.0f %%", loss*100)
		runSim(t, 3, 120*time.Second, links, []int{-1, -1, -1, -1}, nil, loss).log(t)
	}
}

// The goroutines a share and its viewers start (quality notices) end with it.
func TestNetSimLeavesNoGoroutines(t *testing.T) {
	before := runtime.NumGoroutine()
	t.Run("run", func(t *testing.T) {
		links := make([]simLink, 20)
		prefs := make([]int, 20)
		for i := range links {
			links[i] = simLink{capacity: steady(3e6), loss: 0.02, jitter: 100 * time.Millisecond}
			prefs[i] = -1
		}
		runSim(t, 4, 60*time.Second, links, prefs, func(at time.Duration) bool { return at > 20*time.Second && at < 25*time.Second })
	})
	var after int
	for i := 0; i < 50; i++ {
		after = runtime.NumGoroutine()
		if after <= before+2 {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("goroutines before %d, after %d", before, after)
}
