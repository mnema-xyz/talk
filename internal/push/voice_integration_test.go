//go:build integration

package push

import (
	"net/http"
	"testing"

	"github.com/mnema-xyz/talk/v4/internal/chat/core"
)

func TestAVoiceMessageIsPushedAsOne(t *testing.T) {
	defer core.SetVoiceMessagesForTests(true)()
	e := newEnv(t, http.StatusCreated)
	alice, bob := e.member("alice"), e.member("bob")
	ms := 1000
	msg := message(alice, e.general, "")
	msg.Attachments = []core.MediaAttachment{{VoiceMS: &ms}}
	e.publish(msg)
	if got := e.content(bob, e.pushedTo("/device/bob", 1)[0]); got.Body != "Voice message" {
		t.Fatalf("push: %+v", got)
	}
}
