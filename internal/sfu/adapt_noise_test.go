package sfu

import (
	"github.com/pion/rtcp"
	"math/rand/v2"
	"testing"
	"time"
)

// poisson draws a count with the given mean (Knuth), fine for small means.
func poisson(r *rand.Rand, mean float64) int {
	l, k, p := mathExp(-mean), 0, 1.0
	for {
		p *= r.Float64()
		if p <= l {
			return k
		}
		k++
	}
}

func mathExp(x float64) float64 {
	// e^x by series, enough for |x| < 30
	sum, term := 1.0, 1.0
	for i := 1; i < 80; i++ {
		term *= x / float64(i)
		sum += term
	}
	return sum
}

// A viewer pushed to the worst layer by one bad moment, on a link that then
// only has steady random loss: how long until it gets back to the best layer?
func TestNetSimClimbBackUnderSteadyRandomLoss(t *testing.T) {
	for _, tc := range []struct {
		loss float64
		pps  [3]float64 // packets per second the three layers carry
	}{
		{0.002, [3]float64{500, 190, 65}}, {0.005, [3]float64{500, 190, 65}}, {0.01, [3]float64{500, 190, 65}}, {0.02, [3]float64{500, 190, 65}},
	} {
		var secs []float64
		for seed := uint64(1); seed <= 20; seed++ {
			r := rand.New(rand.NewPCG(seed, 7))
			now := time.Unix(1_700_000_000, 0)
			a := newAdapter(now, 2)
			a.layer = 2 // pushed down by trouble
			a.cleanSince = now
			got := -1.0
			for s := 1; s <= 1800; s++ {
				now = now.Add(time.Second)
				n := tc.pps[a.layer]
				loss := float64(poisson(r, n*tc.loss)) / n
				if _, changed := a.observe(now, loss, 60*time.Millisecond); changed && a.layer == 0 {
					got = float64(s)
					break
				}
				if a.layer < 2 && loss >= adaptLossHigh {
					continue
				}
			}
			secs = append(secs, got)
		}
		never := 0
		for _, s := range secs {
			if s < 0 {
				never++
			}
			if tc.loss <= 0.01 && (s < 0 || s > 120) {
				t.Errorf("steady random loss %.1f%%: back on the best layer after %v s", tc.loss*100, s)
			}
		}
		t.Logf("steady random loss %.1f%%: seconds until back on the best layer, per seed (-1 = not within 30 min): %v (never: %d of 20)", tc.loss*100, secs, never)
	}
}

// One report of 5 percent or more is a burst, not the noise of a quiet link:
// it restarts the wait before a move up even though it alone is no trouble.
func TestSingleBurstOfLossRestartsTheWait(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	a := newAdapter(now, 2)
	a.layer = 2
	a.cleanSince = now
	for s := 1; s < int(adaptCleanFor/time.Second); s++ {
		now = now.Add(time.Second)
		if _, changed := a.observe(now, 0, 60*time.Millisecond); changed {
			t.Fatalf("moved up after %d s", s)
		}
	}
	now = now.Add(time.Second)
	a.observe(now, adaptLossHigh, 60*time.Millisecond) // one burst: no trouble, not clean
	for s := 1; s < int(adaptCleanFor/time.Second); s++ {
		now = now.Add(time.Second)
		if _, changed := a.observe(now, 0, 60*time.Millisecond); changed {
			t.Fatalf("moved up %d s after a burst of %.0f percent loss", s, adaptLossHigh*100)
		}
	}
	now = now.Add(time.Second)
	if _, changed := a.observe(now, 0, 60*time.Millisecond); !changed {
		t.Fatal("did not move up once the wait after the burst was over")
	}
}

// Browsers report about every 60 ms. Fed per report, 0.5 percent random loss at
// 125 packets a second reads 20 to 50 percent in some of them: the viewer is
// stepped down as often as the grace period allows and held on the worst
// layer. Measured over a second it is what the link has.
func TestRandomLossAtTheRealReportCadenceIsNoTrouble(t *testing.T) {
	for _, loss := range []float64{0.002, 0.005, 0.01} {
		r := rand.New(rand.NewPCG(5, 6))
		now := time.Unix(1_700_000_000, 0)
		a := newAdapter(now, 2)
		var win lossWindow
		var sent, lost, drops uint32
		for step := 0; step < 60*16; step++ { // 60 s of reports, one every 62.5 ms
			now = now.Add(62500 * time.Microsecond)
			for i := 0; i < 8; i++ { // about 125 packets a second
				sent++
				if r.Float64() < loss {
					lost++
				}
			}
			sample := win.add(now, rtcpBlock(sent, lost))
			if _, changed := a.observe(now, sample, 60*time.Millisecond); changed && a.layer > 0 {
				drops++
			}
		}
		if a.layer != 0 || drops != 0 {
			t.Errorf("loss %.1f%%: ended on layer %d after %d moves down, want to stay on the best layer", loss*100, a.layer, drops)
		}
	}
}

func rtcpBlock(highest, lost uint32) rtcp.ReceptionReport {
	return rtcp.ReceptionReport{SSRC: 1, LastSequenceNumber: highest, TotalLost: lost}
}

func TestLossWindowCountsOverASecondAndAtLeastSomePackets(t *testing.T) {
	var w lossWindow
	now := time.Unix(1_700_000_000, 0)
	if got := w.add(now, rtcpBlock(100, 0)); got != noLossSample {
		t.Fatalf("the first report starts the window, got %v", got)
	}
	// Half a second later: too early whatever it says.
	if got := w.add(now.Add(500*time.Millisecond), rtcpBlock(160, 30)); got != noLossSample {
		t.Fatalf("a window under a second reported %v", got)
	}
	// A second after the start: 100 packets, 5 lost.
	if got := w.add(now.Add(time.Second), rtcpBlock(200, 5)); got < 0.049 || got > 0.051 {
		t.Fatalf("loss over the window = %v, want 0.05", got)
	}
	// A repaired packet takes one off the cumulative count: never negative.
	if got := w.add(now.Add(2*time.Second), rtcpBlock(300, 4)); got != 0 {
		t.Fatalf("loss after a repair = %v, want 0", got)
	}
	// A second with fewer than lossWindowPackets packets goes on to the next.
	if got := w.add(now.Add(3*time.Second), rtcpBlock(310, 6)); got != noLossSample {
		t.Fatalf("a window of ten packets reported %v", got)
	}
	if got := w.add(now.Add(4*time.Second), rtcpBlock(340, 9)); got < 0.1249 || got > 0.1251 {
		t.Fatalf("loss over the stretched window = %v, want 0.125 (5 of 40)", got)
	}
}

// A sender whose counter goes back (a new stream under the same SSRC) must not
// stop the loss measurement for good.
func TestLossWindowMeasuresAgainAfterTheHighestNumberGoesBack(t *testing.T) {
	var w lossWindow
	now := time.Unix(1_700_000_000, 0)
	w.add(now, rtcpBlock(5000, 10))
	if got := w.add(now.Add(2*time.Second), rtcpBlock(100, 0)); got != noLossSample {
		t.Fatalf("the report that went back reported %v", got)
	}
	if got := w.add(now.Add(3*time.Second), rtcpBlock(300, 20)); got < 0.099 || got > 0.101 {
		t.Fatalf("loss after the restart = %v, want 0.1 (20 of 200)", got)
	}
}

// Two bad windows far apart (the viewer was silent in between) are no streak.
func TestBadWindowsFarApartAreNoStreak(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	a := newAdapter(now.Add(-time.Hour), 2)
	a.layer = 0
	now = now.Add(adaptGrace)
	if _, changed := a.observe(now, 0.08, 0); changed {
		t.Fatal("one bad window moved the viewer")
	}
	now = now.Add(10 * time.Minute)
	if _, changed := a.observe(now, 0.08, 0); changed {
		t.Fatal("a bad window ten minutes after another moved the viewer")
	}
	now = now.Add(time.Second)
	if _, changed := a.observe(now, 0.08, 0); !changed {
		t.Fatal("two bad windows a second apart did not move the viewer")
	}
}

// A quiet share needs longer than adaptStreakGap for the packets of a loss
// window. Steady loss moves its viewer down at the second bad window all the
// same, however long the windows are.
func TestSteadyLossOnAQuietShareMovesTheViewerDown(t *testing.T) {
	for _, every := range []time.Duration{time.Second, 2 * time.Second, 4 * time.Second, 6 * time.Second, 15 * time.Second, 30 * time.Second} {
		for _, loss := range []float64{0.08, 0.14} {
			now := time.Unix(1_700_000_000, 0)
			a := newAdapter(now, 2)
			// A clean window first: the share has been quiet for a while.
			for range 2 {
				now = now.Add(max(every, adaptGrace))
				a.observe(now, 0, 60*time.Millisecond)
			}
			for window := 1; window <= 2; window++ {
				now = now.Add(every)
				_, changed := a.observe(now, loss, 60*time.Millisecond)
				if changed != (window == 2) {
					t.Errorf("windows of %v with %.0f%% loss: bad window %d changed the layer: %v", every, loss*100, window, changed)
				}
			}
		}
	}
}

// The same from the packets on: five a second fill a window in six seconds.
func TestSteadyLossMovesTheViewerOfAShareWithFewPackets(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	a := newAdapter(now, 2)
	var win lossWindow
	var sent, lost uint32
	for second := 1; second <= 20; second++ {
		now = now.Add(time.Second)
		sent += 5
		if second%2 == 0 {
			lost++ // one of ten
		}
		if _, changed := a.observe(now, win.add(now, rtcpBlock(sent, lost)), 60*time.Millisecond); changed {
			return
		}
	}
	t.Fatal("ten percent loss for 20 s did not move the viewer down")
}

// A quiet share that falls silent: the windows before and after the silence are no streak.
func TestASilenceOnAQuietShareEndsTheStreak(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	a := newAdapter(now, 2)
	now = now.Add(adaptGrace)
	a.observe(now, 0, 0)
	now = now.Add(6 * time.Second)
	a.observe(now, 0.08, 0)
	now = now.Add(13 * time.Second) // more than two windows of six seconds
	if _, changed := a.observe(now, 0.08, 0); changed {
		t.Fatal("two bad windows with a silence between them moved the viewer")
	}
	now = now.Add(6 * time.Second)
	if _, changed := a.observe(now, 0.08, 0); !changed {
		t.Fatal("the next bad window did not move the viewer")
	}
}
