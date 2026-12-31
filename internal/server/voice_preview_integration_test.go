//go:build integration

package server

import (
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
)

// hasVoiceAt reads an answer and says what it holds under has_voice at the path (a key, or "[0]" for the first of a list).
func hasVoiceAt(t *testing.T, res response, path ...string) bool {
	t.Helper()
	wantStatus(t, strings.Join(path, "."), res, http.StatusOK)
	var value any
	res.decode(t, &value)
	for _, step := range path {
		switch v := value.(type) {
		case []any:
			value = v[0]
		case map[string]any:
			value = v[step]
		}
	}
	object, ok := value.(map[string]any)
	if !ok {
		t.Fatalf("no object at %v: %s", path, res.body)
	}
	voice, _ := object["has_voice"].(bool)
	return voice
}

// A voice message has no words. Where an answer describes a message without sending its files along, it says that it
// is one, so the page can name it.
func TestAnAnswerThatOnlyDescribesAVoiceMessageSaysThatItIsOne(t *testing.T) {
	a, admin, ch := voiceApp(t, nil)
	max := a.register(admin, "max")
	other := a.createChannel(admin, "other", "text")

	res := admin.voice(ch, recording(t))
	wantStatus(t, "voice", res, http.StatusCreated)
	spoken := idOf(t, res)
	written := postMessage(t, admin, ch, map[string]any{"content": "written"})
	postMessage(t, max, ch, map[string]any{"content": "heard it", "reply_to_id": spoken})
	postMessage(t, max, ch, map[string]any{"content": "read it", "reply_to_id": written})

	history := max.get("/api/channels/" + ch.String() + "/messages")
	var messages []struct {
		ReplyTo *struct {
			ID       uuid.UUID `json:"id"`
			HasVoice bool      `json:"has_voice"`
		} `json:"reply_to"`
	}
	history.decode(t, &messages)
	quoted := map[uuid.UUID]bool{}
	for _, m := range messages {
		if m.ReplyTo != nil {
			quoted[m.ReplyTo.ID] = m.ReplyTo.HasVoice
		}
	}
	if !quoted[spoken] || quoted[written] {
		t.Fatalf("has_voice of the quoted messages: %v: %s", quoted, history.body)
	}

	for _, tc := range []struct {
		name string
		msg  uuid.UUID
		want bool
	}{{"voice", spoken, true}, {"text", written, false}} {
		res := admin.forward(tc.msg, other, "")
		wantStatus(t, "forward "+tc.name, res, http.StatusCreated)
		if got := hasVoiceAt(t, admin.get("/api/messages/"+idOf(t, res).String()+"/forward")); got != tc.want {
			t.Errorf("forwarded quote of the %s message: has_voice = %v", tc.name, got)
		}
		wantStatus(t, "remind "+tc.name, admin.post("/api/me/reminders", map[string]any{"message_id": tc.msg, "remind_at": inFuture(24 * 60 * 60 * 1e9)}), http.StatusCreated)
	}
	res = admin.get("/api/me/reminders")
	var reminders struct {
		Items []struct {
			Message struct {
				ID       uuid.UUID `json:"id"`
				HasVoice bool      `json:"has_voice"`
			} `json:"message"`
		} `json:"items"`
	}
	res.decode(t, &reminders)
	listed := map[uuid.UUID]bool{}
	for _, r := range reminders.Items {
		listed[r.Message.ID] = r.Message.HasVoice
	}
	if len(listed) != 2 || !listed[spoken] || listed[written] {
		t.Errorf("has_voice of the reminders: %v: %s", listed, res.body)
	}

	dm := max.mustDM(t, admin).ID
	wantStatus(t, "text in the conversation", max.dmPost(dm, "hello"), http.StatusCreated)
	if hasVoiceAt(t, admin.get("/api/dms"), "[0]", "last_message") {
		t.Error("a text is listed as a voice message")
	}
	wantStatus(t, "voice in the conversation", max.voice(dm, recording(t)), http.StatusCreated)
	if !hasVoiceAt(t, admin.get("/api/dms"), "[0]", "last_message") {
		t.Errorf("the conversation list does not say voice message: %s", admin.get("/api/dms").body)
	}
}
