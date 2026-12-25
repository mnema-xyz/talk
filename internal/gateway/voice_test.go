package gateway

import (
	"testing"

	"github.com/mnema-xyz/talk/v4/internal/chat/core"
)

func TestABotIsToldThatAFileIsAVoiceMessage(t *testing.T) {
	ms := 1000
	got := botAttachments([]core.MediaAttachment{{VoiceMS: &ms}, {}})
	if !got[0].IsVoice || got[1].IsVoice {
		t.Fatalf("is_voice: %+v", got)
	}
}
