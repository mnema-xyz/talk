package ws

import (
	"encoding/json"
	"maps"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v3/internal/auth"
	"github.com/mnema-xyz/talk/v3/internal/metrics"
	"github.com/mnema-xyz/talk/v3/internal/ws/groupline"
	"github.com/mnema-xyz/talk/v3/internal/ws/groupline/grouplinetest"
)

func TestBudgetCountsDropsAndAcceptedEvents(t *testing.T) {
	frames := metrics.WSDropped.With("flood_frame").Load()
	events := metrics.WSDropped.With("flood_event").Load()
	limited := metrics.MLSHandshakes.With("rate_limited").Load()
	received := metrics.WSEventsReceived.Load()

	var b eventBudget
	now := time.Now()
	for range maxFramesPerSec + 3 {
		b.allowFrame(now)
	}
	if got := metrics.WSDropped.With("flood_frame").Load() - frames; got != 3 {
		t.Fatalf("flood_frame = %d, want 3", got)
	}

	b = eventBudget{}
	for range maxEventsPerSec + 2 {
		b.allowEvent("typing", 10, now)
	}
	if got := metrics.WSDropped.With("flood_event").Load() - events; got != 2 {
		t.Fatalf("flood_event = %d, want 2", got)
	}
	if got := metrics.WSEventsReceived.Load() - received; got != maxEventsPerSec {
		t.Fatalf("received = %d, want %d", got, maxEventsPerSec)
	}

	c := testClient(NewHub(nil, nil, nil, nil, openPerms()), auth.User{ID: uuid.New()})
	for range maxGroupPerSec + 1 {
		c.userAllowsEvent(groupline.KindBeat, 10, now)
	}
	if got := metrics.MLSHandshakes.With("rate_limited").Load() - limited; got != 1 {
		t.Fatalf("rate_limited = %d, want 1", got)
	}
}

func TestDeliverCountsSentAndSlowClients(t *testing.T) {
	sent := metrics.WSEventsSent.Load()
	slow := metrics.WSDropped.With("slow_client").Load()
	c := newClient(nil, nil, auth.User{}, 0)
	c.send = make(chan []byte, 1)
	c.deliver([]byte("a"))
	c.deliver([]byte("b"))
	if metrics.WSEventsSent.Load()-sent != 1 || metrics.WSDropped.With("slow_client").Load()-slow != 1 {
		t.Fatal("delivery counters wrong")
	}
}

func TestMessagesForTheMediaGroupAreCounted(t *testing.T) {
	h := NewHub(nil, nil, nil, nil, openPerms())
	t.Cleanup(h.Close)
	sender, talk := testClient(h, auth.User{ID: uuid.New()}), voiceCh()
	h.joinVoice(sender, talk)
	relayed := metrics.MLSHandshakes.With("relayed").Load()
	rejected := metrics.MLSHandshakes.With("rejected").Load()
	bytes := metrics.MLSHandshakeBytes.Load()

	beat := json.RawMessage(`{"heartbeat":"AAAA"}`)
	send := func(ch uuid.UUID, body json.RawMessage) {
		sender.handle(groupline.KindBeat, encodePayload(t, groupline.FromPage{ChannelID: ch, Body: body}))
	}
	send(talk.ID, beat)
	send(uuid.New(), beat)                        // another Talk
	send(talk.ID, json.RawMessage(`{"other":1}`)) // no heartbeat in it
	h.leaveCurrentVoice(sender)
	send(talk.ID, beat) // no seat any more

	if got := metrics.MLSHandshakes.With("relayed").Load() - relayed; got != 1 {
		t.Fatalf("relayed = %d, want 1", got)
	}
	if got := metrics.MLSHandshakes.With("rejected").Load() - rejected; got != 3 {
		t.Fatalf("rejected = %d, want 3", got)
	}
	if got := metrics.MLSHandshakeBytes.Load() - bytes; got != uint64(len(beat)) {
		t.Fatalf("bytes = %d, want %d", got, len(beat))
	}
}

func encodePayload(t *testing.T, payload any) json.RawMessage {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

// pageJoin is the voice_join of a page: more, and its part for the media group.
func pageJoin(t *testing.T, ch uuid.UUID, more map[string]any) json.RawMessage {
	t.Helper()
	payload := map[string]any{"channel_id": ch, "media": mediaProtocol, "tab": "page", "group": groupline.Enter{Package: grouplinetest.KeyPackage("page")}}
	maps.Copy(payload, more)
	return encodePayload(t, payload)
}
