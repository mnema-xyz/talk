package media

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/voicefile"
)

const (
	// voiceSlots is how many recordings may be repacked at once.
	voiceSlots = 4
	// voiceWait is how long a recording waits for a free place.
	voiceWait = 5 * time.Second
)

// errVoiceBusy is the answer when every repack place stays taken.
var errVoiceBusy = httpx.ErrUnavailable("the server is busy, try again shortly")

// voiceGate is the places a repack may take. A slow upload never takes one:
// the caller reads the whole file first.
type voiceGate struct {
	slots chan struct{}
	wait  time.Duration
}

func newVoiceGate(n int, wait time.Duration) *voiceGate {
	return &voiceGate{slots: make(chan struct{}, n), wait: wait}
}

// voiceRepackGate is the process-wide repack limit.
var voiceRepackGate = newVoiceGate(voiceSlots, voiceWait)

// voiceRepack is voicefile.Repack, replaced in tests.
var voiceRepack = voicefile.Repack

// take waits up to g.wait for a place. The slot is held until give.
func (g *voiceGate) take(ctx context.Context) error {
	timer := time.NewTimer(g.wait)
	defer timer.Stop()
	select {
	case g.slots <- struct{}{}:
		return nil
	case <-timer.C:
		return errVoiceBusy
	case <-ctx.Done():
		// The client is gone: nobody reads the answer.
		return errVoiceBusy
	}
}

func (g *voiceGate) give() { <-g.slots }

// SetVoiceRepackForTests replaces the repack function.
func SetVoiceRepackForTests(fn func([]byte) ([]byte, error)) func() {
	if !testing.Testing() {
		panic("media: SetVoiceRepackForTests outside a test")
	}
	old := voiceRepack
	voiceRepack = fn
	return func() { voiceRepack = old }
}

func repackHeld(ctx context.Context, raw []byte) ([]byte, error) {
	if err := voiceRepackGate.take(ctx); err != nil {
		return nil, err
	}
	defer voiceRepackGate.give()
	out, err := voiceRepack(raw)
	if errors.Is(err, voicefile.ErrNotRecording) {
		return nil, httpx.ErrUnsupportedMediaType("not a voice recording")
	}
	return out, err
}
