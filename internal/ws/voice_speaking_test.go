package ws

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/sfu"
)

// rings drains c's queue and returns the "speaking" changes it was told about userID, in order.
func rings(t *testing.T, c *Client, userID uuid.UUID) (out []bool) {
	t.Helper()
	for len(c.send) > 0 {
		var ev struct {
			Type    string
			Payload json.RawMessage
		}
		if err := json.Unmarshal(<-c.send, &ev); err != nil {
			t.Fatal(err)
		}
		var said wire.VoiceSpeaking
		if ev.Type != events.VoiceSpeaking {
			continue
		}
		if err := json.Unmarshal(ev.Payload, &said); err != nil {
			t.Fatal(err)
		}
		if said.UserID == userID {
			out = append(out, said.Active)
		}
	}
	return out
}

func speak(c *Client, active bool) {
	c.handle(events.ClientVoiceSpeaking, json.RawMessage(map[bool]string{true: `{"active":true}`, false: `{"active":false}`}[active]))
}

func sameRings(got []bool, want ...bool) bool {
	if len(got) != len(want) {
		return false
	}
	for i := range got {
		if got[i] != want[i] {
			return false
		}
	}
	return true
}

type ringTalk struct {
	h                          *Hub
	ch                         *core.ChannelInfo
	watcher, outsider, speaker *Client
}

func newRingTalk(t *testing.T, voiceSFU *sfu.SFU) ringTalk {
	t.Helper()
	h := NewHub(nil, nil, voiceSFU, nil, openPerms())
	h.VoiceGrace = time.Hour
	t.Cleanup(h.Close)
	k := ringTalk{h: h, ch: voiceCh()}
	k.watcher = testClient(h, auth.User{ID: uuid.New(), Username: "watcher"})
	k.outsider = testClient(h, auth.User{ID: uuid.New(), Username: "outsider"})
	k.speaker = testClient(h, auth.User{ID: uuid.New(), Username: "speaker"})
	h.joinVoice(k.watcher, k.ch)
	h.joinVoice(k.speaker, k.ch)
	speak(k.speaker, true)
	if got := rings(t, k.watcher, k.speaker.User.ID); !sameRings(got, true) {
		t.Fatalf("before the drop the watcher heard %v", got)
	}
	return k
}

func TestADroppedSocketTakesTheSpeakingRingDown(t *testing.T) {
	k := newRingTalk(t, nil)
	id := k.speaker.User.ID
	k.h.unregister(k.speaker)
	if got := rings(t, k.watcher, id); !sameRings(got, false) {
		t.Errorf("at the drop the watcher heard %v, want stopped", got)
	}
	if got := rings(t, k.outsider, id); got != nil {
		t.Errorf("somebody outside the Talk heard %v", got)
	}

	back := testClient(k.h, k.speaker.User)
	k.h.joinVoice(back, k.ch)
	speak(back, true)
	if got := rings(t, k.watcher, id); !sameRings(got, true) {
		t.Errorf("speaking again after the return, the watcher heard %v", got)
	}
}

func TestTheEndOfAGraceSaysNothingMoreAboutSpeaking(t *testing.T) {
	k := newRingTalk(t, nil)
	id := k.speaker.User.ID
	k.h.unregister(k.speaker)
	rings(t, k.watcher, id)
	k.h.KickFromVoice(id)
	if got := rings(t, k.watcher, id); got != nil {
		t.Errorf("a kick during the grace time repeated %v", got)
	}
	if inRoom(k.h, k.ch.ID, id) {
		t.Error("the seat is still there")
	}
}

func TestAnOldSocketThatDropsLateLeavesTheNewRingAlone(t *testing.T) {
	k := newRingTalk(t, nil)
	id := k.speaker.User.ID
	back := testClient(k.h, k.speaker.User)
	k.h.joinVoice(back, k.ch)
	speak(back, true)
	rings(t, k.watcher, id)
	k.h.unregister(k.speaker)
	if got := rings(t, k.watcher, id); got != nil {
		t.Errorf("the watcher heard %v although the member is speaking", got)
	}
}

func TestASeatTakenByANewConnectionTakesTheOldRingDown(t *testing.T) {
	voiceSFU, err := sfu.NewSFU(0, 0, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	k := newRingTalk(t, voiceSFU)
	id := k.speaker.User.ID
	k.h.joinVoice(testClient(k.h, k.speaker.User), k.ch)
	if got := rings(t, k.watcher, id); !sameRings(got, false) {
		t.Errorf("the watcher heard %v, want stopped", got)
	}
}

func TestAGuestHearsThatADroppedSpeakerStopped(t *testing.T) {
	k := newGuestTalk(t)
	k.h.VoiceGrace = time.Hour
	k.h.joinVoice(k.member, k.ch)
	max, mia := k.guest(), k.guest()
	k.h.joinVoice(max, k.ch)
	k.h.joinVoice(mia, k.ch)
	speak(mia, true)
	rings(t, max, mia.User.ID)
	rings(t, k.member, mia.User.ID)
	k.h.unregister(mia)
	for name, c := range map[string]*Client{"guest": max, "member": k.member} {
		if got := rings(t, c, mia.User.ID); !sameRings(got, false) {
			t.Errorf("the %s heard %v, want stopped", name, got)
		}
	}
}
