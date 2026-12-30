//go:build integration

package server

import (
	"net/http"
	"sync"
	"testing"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
)

func (c *client) voiceOnce(ch uuid.UUID, data []byte, nonce string) response {
	c.a.t.Helper()
	return c.uploadParts(voiceURL(ch), append([]formPart{field("nonce", nonce)}, voiceParts(data, voicePeaks)...)...)
}

func (a *app) requireVoiceMessages(want int) {
	a.t.Helper()
	var messages, files int
	if err := a.db.QueryRow(a.t.Context(), `SELECT (SELECT COUNT(*) FROM messages), (SELECT COUNT(*) FROM media)`).Scan(&messages, &files); err != nil {
		a.t.Fatal(err)
	}
	if messages != want || files != want {
		a.t.Fatalf("%d messages and %d files, want %d of each", messages, files, want)
	}
}

func TestAVoiceMessageSentAgainIsTheSameMessage(t *testing.T) {
	a, admin, ch := voiceApp(t, nil)
	alice, bob := a.register(admin, "alice"), a.register(admin, "bob")
	nonce := uuid.NewString()

	var first, again core.Message
	res := alice.voiceOnce(ch, recording(t), nonce)
	wantStatus(t, "first", res, http.StatusCreated)
	res.decode(t, &first)
	res = alice.voiceOnce(ch, recording(t), nonce)
	wantStatus(t, "again", res, http.StatusOK)
	res.decode(t, &again)
	if again.ID != first.ID || len(again.Attachments) != 1 {
		t.Fatalf("the second answer is another message: %s", res.body)
	}
	a.requireVoiceMessages(1)

	// The id belongs to its author alone, and to one conversation.
	wantStatus(t, "somebody else's send", bob.voiceOnce(ch, recording(t), nonce), http.StatusCreated)
	other := a.createChannel(admin, "other", "text")
	wantStatus(t, "another channel", alice.voiceOnce(other, recording(t), nonce), http.StatusBadRequest)
	wantStatus(t, "no id", alice.voiceOnce(ch, recording(t), "twice"), http.StatusBadRequest)
	a.requireVoiceMessages(2)

	wantStatus(t, "delete", alice.delete("/api/channels/"+ch.String()+"/messages/"+first.ID.String()), http.StatusNoContent)
	wantStatus(t, "sent again after it was deleted", alice.voiceOnce(ch, recording(t), nonce), http.StatusGone)
}

func TestAVoiceMessageSentTwiceAtOnceIsStoredOnce(t *testing.T) {
	a, admin, ch := voiceApp(t, nil)
	alice := a.register(admin, "alice")
	entered, release, _ := blockedRepacks(t)
	nonce := uuid.NewString()

	answers := make([]response, 2)
	var wg sync.WaitGroup
	for i := range answers {
		wg.Go(func() { answers[i] = alice.voiceOnce(ch, recording(t), nonce) })
	}
	// Both passed the first look at the nonce: only the insert can tell them apart.
	<-entered
	<-entered
	release()
	wg.Wait()

	ids := map[uuid.UUID]bool{}
	created := 0
	for _, res := range answers {
		if res.status == http.StatusCreated {
			created++
		} else {
			wantStatus(t, "the later one", res, http.StatusOK)
		}
		var msg core.Message
		res.decode(t, &msg)
		ids[msg.ID] = true
	}
	if created != 1 || len(ids) != 1 {
		t.Fatalf("%d created, %d different messages", created, len(ids))
	}
	a.requireVoiceMessages(1)
	if n := a.store.Len(); n != 1 {
		t.Fatalf("%d stored files, want the one of the message", n)
	}
}
