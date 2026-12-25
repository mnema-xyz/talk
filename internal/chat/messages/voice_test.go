package messages

import (
	"testing"

	"github.com/mnema-xyz/talk/v4/internal/chat/core"
)

func TestTheVoiceFieldsOfAFile(t *testing.T) {
	ms := 1000
	fill := func(isBot bool, ms *int) core.MediaAttachment {
		var a core.MediaAttachment
		applyVoice(&a, isBot, ms, make([]byte, 64))
		return a
	}
	if a := fill(false, &ms); a.VoiceMS != nil || a.VoicePeaks != nil {
		t.Fatalf("shut: %+v", a)
	}
	defer core.SetVoiceMessagesForTests(true)()
	if a := fill(false, &ms); a.VoiceMS == nil || len(a.VoicePeaks) != 64 || a.IsVoice {
		t.Fatalf("member: %+v", a)
	}
	if a := fill(true, &ms); !a.IsVoice {
		t.Fatalf("bot: %+v", a)
	}
	if a := fill(true, nil); a.IsVoice || a.VoicePeaks != nil {
		t.Fatalf("another file: %+v", a)
	}
}
