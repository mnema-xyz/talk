package ws

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/metrics"
	"github.com/mnema-xyz/talk/v4/internal/ws/groupline"
)

func frameOf(eventType string, payloadBytes int) []byte {
	pad := strings.Repeat("x", payloadBytes)
	return []byte(`{"type":"` + eventType + `","payload":{"t":1,"pad":"` + pad + `"}}`)
}

func TestPeekEventTypeReadsOnlyAFirstTypeMember(t *testing.T) {
	for frame, want := range map[string]string{
		`{"type":"typing","payload":{}}`:        "typing",
		`{ "type" : "ping" , "payload":1}`:      "ping",
		`{"payload":{"a":1},"type":"typing"}`:   "",
		`{"type":5}`:                            "",
		`["type","ping"]`:                       "",
		`not json`:                              "",
		``:                                      "",
		`{"type":"` + strings.Repeat("a", 5000): "",
	} {
		got, ok := peekEventType([]byte(frame))
		if got != want || ok != (want != "") {
			t.Errorf("peekEventType(%.40q) = %q, %v", frame, got, ok)
		}
	}
}

func TestPayloadCapsPerEventType(t *testing.T) {
	if payloadCap("typing") != smallEventPayload || payloadCap("voice_speaking") != smallEventPayload {
		t.Fatal("ordinary events must stay small")
	}
	// The largest join, offer and commit the group takes have to fit.
	for typ, want := range map[string]int{
		"webrtc_answer": 64 << 10, events.ClientVoiceJoin: 2 << 10, groupline.KindOffer: 2 << 10,
		groupline.KindPropose: 8 << 10, groupline.KindCommit: 128 << 10, groupline.KindProof: smallEventPayload,
	} {
		if payloadCap(typ) != want {
			t.Fatalf("%s cap = %d", typ, payloadCap(typ))
		}
	}
	if payloadCap("webrtc_candidate") != 2<<10 || payloadCap("webrtc_diag") != 4<<10 {
		t.Fatal("candidate and diagnostic caps changed")
	}
}

func TestEventBudgetDropsOversizedOrdinaryPayloads(t *testing.T) {
	var b eventBudget
	now := time.Now()
	if !b.allowEvent("typing", smallEventPayload, now) {
		t.Fatal("a payload at the cap was refused")
	}
	if b.allowEvent("typing", smallEventPayload+1, now) {
		t.Fatal("a payload over the cap was admitted")
	}
}

// Oversized frames of ordinary events are dropped before they are decoded or
// reach a handler; frames of the large event types and sane ones still pass.
func TestDispatchDropsOversizedFramesBeforeDecoding(t *testing.T) {
	h := NewHub(nil, nil, nil, nil, openPerms())
	c := testClient(h, auth.User{ID: uuid.New()})
	drainTypes(t, c)
	var budget eventBudget
	dropped := metrics.WSDropped.With("oversize_event").Load()
	for range 40 {
		c.dispatchFrame(&budget, frameOf("typing", 60<<10))
		c.dispatchFrame(&budget, frameOf("ping", 60<<10))
	}
	if got := metrics.WSDropped.With("oversize_event").Load() - dropped; got != 80 {
		t.Fatalf("oversize drops = %d, want 80", got)
	}
	if len(c.send) != 0 {
		t.Fatal("an oversized ping was still answered")
	}
	c.dispatchFrame(&budget, frameOf("ping", 100))
	if len(c.send) != 1 {
		t.Fatal("a normal ping was not answered")
	}
	if frameTooLarge(frameOf("webrtc_answer", 50<<10)) || !frameTooLarge(frameOf("webrtc_candidate", 5<<10)) {
		t.Fatal("answers may be large, candidates may not")
	}
	// A frame with the type last is judged after decoding, by the budget.
	late, _ := json.Marshal(map[string]any{"payload": map[string]string{"pad": strings.Repeat("x", 8<<10)}, "type": "ping"})
	c.dispatchFrame(&budget, late)
	if len(c.send) != 1 {
		t.Fatal("an oversized ping with its type last was answered")
	}
}

func TestUserBudgetIsSharedAcrossConnections(t *testing.T) {
	var u userBudgets
	id, other := uuid.New(), uuid.New()
	now := time.Now()
	allowed := 0
	for range 3 * maxEventsPerSec {
		if u.allowEvent(id, "typing", 10, 1, now) {
			allowed++
		}
	}
	if allowed != maxUserEventsPerSec {
		t.Fatalf("an account got %d events in a second, want %d", allowed, maxUserEventsPerSec)
	}
	if !u.allowEvent(other, "typing", 10, 1, now) {
		t.Fatal("another account was limited")
	}
	if !u.allowEvent(id, "typing", 10, 1, now.Add(time.Second)) {
		t.Fatal("the window did not roll")
	}
	for range 3 * maxFramesPerSec {
		u.allowFrame(id, 1, now.Add(2*time.Second))
	}
	if u.allowFrame(id, 1, now.Add(2*time.Second)) {
		t.Fatal("frame cap not applied")
	}
	u.forget(id)
	if !u.allowFrame(id, 1, now.Add(2*time.Second)) {
		t.Fatal("forgotten account kept its window")
	}
}

func TestTheBudgetOfTheMediaGroupCoversAllSocketsOfTheAccount(t *testing.T) {
	var u userBudgets
	id := uuid.New()
	now := time.Now()
	allowed := 0
	for i := range 2 * maxGroupPerSec {
		if u.allowEvent(id, []string{groupline.KindBeat, groupline.KindProof}[i%2], 1<<10, 1, now) {
			allowed++
		}
	}
	if allowed != maxGroupPerSec {
		t.Fatalf("an account sent %d messages in a second, want %d", allowed, maxGroupPerSec)
	}
	// All 150 members let in within a second, with commits of the largest size.
	later := now.Add(time.Second)
	for i := range (maxTalkMembers + groupline.MaxAdds - 1) / groupline.MaxAdds {
		if !u.allowEvent(id, groupline.KindCommit, 125<<10, 1, later) {
			t.Fatalf("commit %d of an honest lead was refused", i+1)
		}
	}
	if u.allowEvent(id, groupline.KindCommit, 125<<10, 1, later) {
		t.Fatal("bytes beyond the shared budget were admitted")
	}
	if !u.allowEvent(id, "webrtc_answer", 10, 1, now) {
		t.Fatal("signaling is metered per connection only")
	}
}

func TestUserBudgetSweepsIdleAccounts(t *testing.T) {
	var u userBudgets
	now := time.Now()
	for range 50 {
		u.allowFrame(uuid.New(), 1, now)
	}
	u.allowFrame(uuid.New(), 1, now.Add(2*userBudgetSweepEvery))
	if len(u.m) != 1 {
		t.Fatalf("%d windows kept after the sweep, want 1", len(u.m))
	}
}
