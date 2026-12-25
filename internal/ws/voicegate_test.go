package ws

import (
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v3/internal/auth"
)

func TestVoiceGateAllowsABurstThenOnePerSecond(t *testing.T) {
	var g voiceGate
	u, other := uuid.New(), uuid.New()
	now := time.Now()
	for i := range 3 {
		if !g.take(u, now) {
			t.Fatalf("token %d refused", i)
		}
	}
	if g.take(u, now) {
		t.Fatal("fourth in the same instant accepted")
	}
	if !g.take(other, now) {
		t.Fatal("another user shares the bucket")
	}
	if g.take(u, now.Add(500*time.Millisecond)) {
		t.Fatal("half a second refilled a token")
	}
	if !g.take(u, now.Add(1100*time.Millisecond)) {
		t.Fatal("no token after a second")
	}
	// A long idle time refills to the burst, not beyond.
	later := now.Add(time.Hour)
	for i := range 3 {
		if !g.take(u, later) {
			t.Fatalf("token %d after idling refused", i)
		}
	}
	if g.take(u, later) {
		t.Fatal("more than the burst after idling")
	}
	g.forget(u)
	if !g.take(u, later) {
		t.Fatal("forgotten user starts empty")
	}
}

func TestAVoiceJoinOverTheAllowanceIsToldToTryAgain(t *testing.T) {
	h := NewHub(nil, nil, nil, nil, openPerms())
	c := testClient(h, auth.User{ID: uuid.New()})
	ch := uuid.New()
	for range int(voiceChurnBurst) {
		h.voiceGate.take(c.User.ID, time.Now())
	}

	c.handle("voice_join", pageJoin(t, ch, nil))

	got := sentEvents(t, c, "voice_kicked")
	if len(got) != 1 || got[0]["channel_id"] != ch.String() || got[0]["reason"] != "voice_busy" {
		t.Fatalf("voice_kicked = %+v", got)
	}
	if c.currentVoice() != nil {
		t.Fatal("refused join seated the user")
	}
}

// A page from before the media group ordered by the server gets no seat: it is
// told a reason whose text asks to reload. It is told so before the Talk is
// looked up, so it cannot open one from a lobby either.
func TestAnOldPageIsAskedToReload(t *testing.T) {
	for name, payload := range map[string]string{
		"does not say anything": `{"channel_id":"%s"}`,
		"another protocol":      `{"channel_id":"%s","media":1,"tab":"page"}`,
		"does not name itself":  `{"channel_id":"%s","media":2,"group":{"package":"cGFja2FnZQ=="}}`,
		"has too long a name":   `{"channel_id":"%s","media":2,"group":{"package":"cGFja2FnZQ=="},"tab":"` + strings.Repeat("x", 65) + `"}`,
	} {
		t.Run(name, func(t *testing.T) {
			h := NewHub(nil, nil, nil, nil, openPerms())
			t.Cleanup(h.Close)
			c, ch := testClient(h, auth.User{ID: uuid.New()}), voiceCh()

			c.handle("voice_join", []byte(strings.Replace(payload, "%s", ch.ID.String(), 1)))

			got := sentEvents(t, c, "voice_kicked")
			if len(got) != 1 || got[0]["channel_id"] != ch.ID.String() || got[0]["reason"] != "media_unavailable" {
				t.Fatalf("voice_kicked = %+v", got)
			}
			if inRoom(h, ch.ID, c.User.ID) {
				t.Fatal("the page has a seat")
			}
		})
	}
}
