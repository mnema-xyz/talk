package push

import (
	"testing"

	"github.com/mnema-xyz/talk/v4/internal/chat/core"
)

func TestAVoiceMessagesPushSaysSo(t *testing.T) {
	ms := 1000
	msg := core.Message{Attachments: []core.MediaAttachment{{VoiceMS: &ms}}}
	if voicePush(msg) {
		t.Fatal("a shut flag says voice")
	}
	defer core.SetVoiceMessagesForTests(true)()
	if !voicePush(msg) || voicePush(core.Message{Attachments: []core.MediaAttachment{{}}}) {
		t.Fatal("which file is a voice message")
	}
	for locale, want := range map[string]string{"en": "Voice message", "de": "Sprachnachricht"} {
		if got := previewLine(Notice{HasVoice: true, HasFiles: true}, locale, true); got != want {
			t.Errorf("%s: %q", locale, got)
		}
	}
}
