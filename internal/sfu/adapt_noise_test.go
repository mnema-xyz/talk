package sfu

import (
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
