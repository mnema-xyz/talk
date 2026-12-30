package gateway

import (
	"testing"

	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/events"
)

func TestABotIsToldThatAFileIsAVoiceMessage(t *testing.T) {
	ms := 1000
	got := botAttachments([]core.MediaAttachment{{VoiceMS: &ms}, {}})
	if !got[0].IsVoice || got[1].IsVoice {
		t.Fatalf("is_voice: %+v", got)
	}
}

// The text of a voice message is for members who read it: no bot is sent it.
func TestNoBotIsSentTheTextOfAVoiceMessage(t *testing.T) {
	if name, _, ok := event(events.VoiceText); ok {
		t.Fatalf("voice_text is dispatched to bots as %s", name)
	}
}
