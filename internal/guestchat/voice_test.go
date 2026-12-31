package guestchat

import (
	"testing"

	"github.com/mnema-xyz/talk/v4/internal/chat/core"
)

func TestAGuestGetsTheLengthAndLoudnessOfAVoiceMessage(t *testing.T) {
	ms, peaks := 1000, []byte{1, 2}
	got := filesOf([]core.MediaAttachment{{VoiceMS: &ms, VoicePeaks: peaks}, {}})
	if got[0].VoiceMS == nil || *got[0].VoiceMS != ms || string(got[0].VoicePeaks) != string(peaks) || got[1].VoiceMS != nil {
		t.Fatalf("files: %+v", got)
	}
}
