//go:build integration

package server

import (
	"errors"
	"io"
	"net/http"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/config"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

func (c *client) voiceOnce(ch uuid.UUID, data []byte, nonce string) response {
	c.a.t.Helper()
	return c.uploadParts(voiceURL(ch)+"?nonce="+nonce, voiceParts(data, voicePeaks)...)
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

// A page whose answer was lost sends the recording again. Whatever would
// refuse a new voice message by then, the stored one is the answer, as for a
// text message.
func TestAVoiceMessageSentAgainIsAnsweredWhateverHoldsBackANewOne(t *testing.T) {
	small := func(cfg *config.Config) { cfg.UploadQuotaMBPerDay = 1 }
	for name, tc := range map[string]struct {
		adjust  func(*config.Config)
		refuse  func(a *app, admin, alice *client, ch uuid.UUID)
		refused int
		// Slow mode counts from a message that was sent while it was on.
		beforehand bool
	}{
		"slow mode": {nil, func(a *app, _, _ *client, ch uuid.UUID) {
			a.runSQL(`UPDATE channels SET slow_mode_seconds = 600 WHERE id = $1`, ch)
		}, http.StatusTooManyRequests, true},
		"a timeout": {nil, func(a *app, admin, alice *client, _ uuid.UUID) {
			wantStatus(a.t, "timeout", admin.post("/api/admin/users/"+alice.user.ID.String()+"/timeout", map[string]any{"duration_seconds": 600}), http.StatusOK)
		}, http.StatusForbidden, false},
		"a full quota": {small, func(a *app, _, alice *client, _ uuid.UUID) {
			a.runSQL(`UPDATE upload_usage SET bytes = 1 << 20 WHERE user_id = $1`, alice.user.ID)
		}, http.StatusTooManyRequests, false},
	} {
		t.Run(name, func(t *testing.T) {
			a, admin, ch := voiceApp(t, tc.adjust)
			alice := a.register(admin, "alice")
			nonce := uuid.NewString()
			if tc.beforehand {
				tc.refuse(a, admin, alice, ch)
			}
			var first, again core.Message
			res := alice.voiceOnce(ch, recording(t), nonce)
			wantStatus(t, "first", res, http.StatusCreated)
			res.decode(t, &first)

			if !tc.beforehand {
				tc.refuse(a, admin, alice, ch)
			}
			wantStatus(t, "a new one", alice.voiceOnce(ch, recording(t), uuid.NewString()), tc.refused)
			res = alice.voiceOnce(ch, recording(t), nonce)
			wantStatus(t, "the same again", res, http.StatusOK)
			res.decode(t, &again)
			if again.ID != first.ID {
				t.Fatalf("another message: %s", res.body)
			}
			a.requireVoiceMessages(1)
		})
	}
}

func TestAVoiceMessageSentAgainStaysHiddenWithItsChannel(t *testing.T) {
	a, admin, ch := voiceApp(t, nil)
	alice := a.register(admin, "alice")
	nonce := uuid.NewString()
	wantStatus(t, "first", alice.voiceOnce(ch, recording(t), nonce), http.StatusCreated)
	hide := overwrite("role", everyoneID(t, admin), 0, perm.ViewChannel)
	wantStatus(t, "hide", putOverwrites(admin, "channels", ch, hide), http.StatusNoContent)
	hidden := alice.voiceOnce(ch, recording(t), nonce)
	missing := alice.voiceOnce(uuid.New(), recording(t), nonce)
	wantStatus(t, "hidden", hidden, http.StatusNotFound)
	if string(hidden.body) != string(missing.body) {
		t.Fatalf("a hidden channel answers %s, a missing one %s", hidden.body, missing.body)
	}
}

// The server knows its answer to a repeat before the recording has arrived. A
// browser that is still sending when the answer comes can lose it and then
// says that there is no connection, so the recording is read first. (What is
// left of a short one, up to 256 KB, net/http reads by itself.)
func TestTheAnswerToARepeatWaitsForTheWholeRecording(t *testing.T) {
	for name, tc := range map[string]struct {
		deleted bool
		answer  string
	}{
		"the message is there":         {false, "HTTP/1.1 200"},
		"the message is deleted since": {true, "HTTP/1.1 410"},
	} {
		t.Run(name, func(t *testing.T) {
			a, admin, ch := voiceApp(t, nil)
			alice := a.register(admin, "alice")
			nonce := uuid.NewString()
			var first core.Message
			res := alice.voiceOnce(ch, recording(t), nonce)
			wantStatus(t, "first", res, http.StatusCreated)
			res.decode(t, &first)
			if tc.deleted {
				wantStatus(t, "delete", alice.delete("/api/channels/"+ch.String()+"/messages/"+first.ID.String()), http.StatusNoContent)
			}

			long := append(recording(t), make([]byte, 1<<20)...)
			conn, rest := alice.halfVoice(voiceURL(ch)+"?nonce="+nonce, long)
			if err := conn.SetReadDeadline(time.Now().Add(500 * time.Millisecond)); err != nil {
				t.Fatal(err)
			}
			early := make([]byte, 12)
			if n, err := conn.Read(early); !errors.Is(err, os.ErrDeadlineExceeded) {
				t.Fatalf("answered %q after half of the recording (%v)", early[:n], err)
			}
			if _, err := conn.Write(rest); err != nil {
				t.Fatal(err)
			}
			if err := conn.SetReadDeadline(time.Now().Add(10 * time.Second)); err != nil {
				t.Fatal(err)
			}
			answer := make([]byte, len(tc.answer))
			if _, err := io.ReadFull(conn, answer); err != nil || string(answer) != tc.answer {
				t.Fatalf("answered %q, %v, want %s", answer, err, tc.answer)
			}
		})
	}
}
