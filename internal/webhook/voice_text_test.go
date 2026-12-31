package webhook

import (
	"testing"

	"github.com/mnema-xyz/talk/v4/internal/events/wire"
)

// Outgoing webhooks carry no text of a voice message.
func TestNoWebhookIsSentTheTextOfAVoiceMessage(t *testing.T) {
	if name, ok := translate(wire.VoiceText{Text: "words"}); ok {
		t.Fatalf("voice_text is delivered to webhooks as %s", name)
	}
}
