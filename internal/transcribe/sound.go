package transcribe

import (
	"context"
	"math"

	"github.com/pion/opus"

	"github.com/mnema-xyz/talk/v4/internal/voicefile"
)

const (
	// rate is what the model hears, in samples per second.
	rate = 16000

	// The longest Opus packet is 120 ms.
	maxPacketSamples = rate * 120 / 1000

	// The model's memory grows with the length of what it hears at once: five
	// minutes in one go were killed at 2 GB, pieces of 30 s stay below 1.7.
	maxPiece = 30 * rate
	// A piece ends at the quietest moment of its last five seconds.
	cutRange = 5 * rate
	// A moment is as long as a short pause between two words.
	moment     = rate / 5
	momentStep = rate / 50

	// The model fails on a piece that is shorter than its first filter.
	minPiece = rate / 2

	// A piece that never gets louder than this (-70 dB) holds no voice.
	silence = 10
	// The model hears nothing in very quiet sound, so every piece is made as
	// loud as this before it gets it.
	loudest = 0.9 * math.MaxInt16
)

// decode returns the sound of a voice message as the model wants it: one
// channel, without the encoder's pre-skip. The decoder is written in Go, so
// the worst that a hostile packet can do is an error or a panic.
func decode(ctx context.Context, track *voicefile.Track) ([]int16, error) {
	dec, err := opus.NewDecoderWithOutput(rate, 1)
	if err != nil {
		return nil, err
	}
	const step = 48000 / rate
	pcm := make([]int16, 0, track.Samples/step+maxPacketSamples)
	out := make([]int16, maxPacketSamples)
	for _, packet := range track.Packets {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		n, err := dec.DecodeToInt16(packet, out)
		if err != nil {
			return nil, err
		}
		pcm = append(pcm, out[:n]...)
	}
	return pcm[min(track.PreSkip/step, len(pcm)):], nil
}

// pieces cuts the sound into parts of at most 30 s, pause or not.
func pieces(pcm []int16) [][]int16 {
	var out [][]int16
	for len(pcm) > maxPiece {
		cut := maxPiece - cutRange + quietest(pcm[maxPiece-cutRange:maxPiece])
		out = append(out, pcm[:cut])
		pcm = pcm[cut:]
	}
	return append(out, pcm)
}

// quietest returns the middle of the moment with the least sound in it.
func quietest(pcm []int16) int {
	best, at := math.Inf(1), 0
	for from := 0; from+moment <= len(pcm); from += momentStep {
		var sum float64
		for _, s := range pcm[from : from+moment] {
			sum += float64(s) * float64(s)
		}
		if sum < best {
			best, at = sum, from
		}
	}
	return at + moment/2
}

// level returns a piece as loud as the model needs it, or nil when there is
// nothing to hear in it.
func level(pcm []int16) []int16 {
	peak := 0
	for _, s := range pcm {
		peak = max(peak, int(s), -int(s))
	}
	if peak <= silence {
		return nil
	}
	gain := loudest / float64(peak)
	out := make([]int16, max(len(pcm), minPiece))
	for i, s := range pcm {
		out[i] = int16(float64(s) * gain)
	}
	return out
}
