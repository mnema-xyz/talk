package media

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestARepackPlaceIsWaitedForOnlySoLong(t *testing.T) {
	g := newVoiceGate(1, time.Millisecond)
	if err := g.take(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := g.take(context.Background()); !errors.Is(err, errVoiceBusy) {
		t.Fatalf("second take: %v, want busy", err)
	}
	g.give()
	if err := g.take(context.Background()); err != nil {
		t.Fatalf("after give: %v", err)
	}
}

func TestOnlyOurOwnMP4HasAVoiceLength(t *testing.T) {
	for name, in := range map[string][]byte{
		"empty":         nil,
		"no movie":      {0, 0, 0, 8, 'f', 't', 'y', 'p'},
		"broken size":   {0, 0, 0, 99, 'm', 'o', 'o', 'v'},
		"no header":     {0, 0, 0, 8, 'm', 'o', 'o', 'v'},
		"short header":  {0, 0, 0, 16, 'm', 'o', 'o', 'v', 0, 0, 0, 8, 'm', 'v', 'h', 'd'},
		"not a box mp4": []byte("hello, this is text"),
	} {
		if ms, err := voiceDurationMS(in); err == nil {
			t.Errorf("%s: length %d, want an error", name, ms)
		}
	}
}
