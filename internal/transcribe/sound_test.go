package transcribe

import (
	"context"
	"math"
	"math/rand/v2"
	"testing"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/voicefile"
)

func tone(seconds float64, loud int16) []int16 {
	pcm := make([]int16, int(seconds*rate))
	for i := range pcm {
		pcm[i] = int16(float64(loud) * math.Sin(2*math.Pi*300*float64(i)/rate))
	}
	return pcm
}

func TestSoundIsCutAtTheQuietestMomentOfTheLastFiveSeconds(t *testing.T) {
	pcm := tone(70, 8000)
	pause := func(at float64) {
		clear(pcm[int(at*rate):int((at+0.3)*rate)])
	}
	pause(10)   // too early to count
	pause(27.5) // the first cut
	pause(55)   // the second, 27.4 s behind it
	parts := pieces(pcm)
	if len(parts) != 3 {
		t.Fatalf("%d pieces", len(parts))
	}
	sum := 0
	for i, want := range []float64{27.65, 55.15, 70} {
		sum += len(parts[i])
		if at := float64(sum) / rate; math.Abs(at-want) > 0.11 {
			t.Errorf("cut %d at %.2f s, want about %.2f", i, at, want)
		}
	}
}

func TestNoPieceIsLongerThanThirtySeconds(t *testing.T) {
	for _, seconds := range []float64{0, 0.02, 29.99, 30, 30.01, 60, 305} {
		pcm := tone(seconds, 8000)
		sum := 0
		for _, part := range pieces(pcm) {
			sum += len(part)
			if len(part) > maxPiece || (len(part) == 0 && seconds > 0) {
				t.Errorf("%.2f s: a piece of %d samples", seconds, len(part))
			}
		}
		if sum != len(pcm) {
			t.Errorf("%.2f s: %d of %d samples", seconds, sum, len(pcm))
		}
	}
}

func TestAQuietPieceIsMadeLoudAndASilentOneLeftOut(t *testing.T) {
	for _, loud := range []int16{30, 8000, math.MaxInt16} {
		peak := 0
		for _, s := range level(tone(1, loud)) {
			peak = max(peak, int(s), -int(s))
		}
		if math.Abs(float64(peak)-loudest) > 2 {
			t.Errorf("%d became %d", loud, peak)
		}
	}
	if level([]int16{math.MinInt16, 0})[0] != -29490 {
		t.Error("the lowest value")
	}
	if level(tone(1, silence)) != nil || level(nil) != nil {
		t.Error("silence was kept")
	}
	if n := len(level([]int16{1000})); n != minPiece {
		t.Errorf("a piece of one sample became %d", n)
	}
}

func TestTheEncodersPreSkipIsNotHeard(t *testing.T) {
	track, err := voicefile.Read(voice(t, 1, 0.5))
	if err != nil {
		t.Fatal(err)
	}
	pcm, err := decode(t.Context(), track)
	if want := (48000 - 312) / 3; err != nil || len(pcm) != want {
		t.Fatalf("%d samples, want %d (%v)", len(pcm), want, err)
	}
}

func TestDecodingStopsWhenTheJobEnds(t *testing.T) {
	track, err := voicefile.Read(voice(t, 1, 0.5))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := decode(ctx, track); err == nil {
		t.Fatal("decoded")
	}
}

// Noise in packets of every kind the format has: whatever the decoder makes
// of it, the answer comes back, soon, and is never longer than the file says.
func TestHostilePacketsNeitherStopNorStallTheProgram(t *testing.T) {
	const rounds = 4
	r := rand.New(rand.NewPCG(1, 2))
	for kind := range 256 {
		for range rounds {
			track := &voicefile.Track{Channels: 1}
			for range 10 {
				p := make([]byte, 1+r.IntN(1500))
				for i := range p {
					p[i] = byte(r.Uint32())
				}
				p[0] = byte(kind)
				track.Packets = append(track.Packets, p)
			}
			began := time.Now()
			parts, _ := prepare(t.Context(), track)
			if took := time.Since(began); took > 20*time.Second || len(parts) > 1 {
				t.Fatalf("kind %#x: %d pieces after %v", kind, len(parts), took)
			}
		}
	}
}
