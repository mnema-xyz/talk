package ws

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/perm/permtest"
	"github.com/mnema-xyz/talk/v4/internal/sfu"
	"github.com/mnema-xyz/talk/v4/internal/ws/groupline"
	"github.com/mnema-xyz/talk/v4/internal/ws/groupline/grouplinetest"
	"github.com/pion/webrtc/v4"
)

// keptTalk is a Talk with a real SFU, and a member in its media group whose
// WebSocket has just dropped.
type keptTalk struct {
	f    *permtest.Fixture
	h    *Hub
	talk *core.ChannelInfo
	gone *Client
	peer *sfu.Peer
}

func groupJoin(keep bool) joinMode {
	return joinMode{resume: keep, keep: keep, enter: groupline.Enter{Package: grouplinetest.KeyPackage("page")}}
}

func newKeptTalk(t *testing.T) *keptTalk {
	t.Helper()
	f := permtest.NewFixture()
	svc := perm.NewServiceFrom(func(context.Context, time.Time) (*perm.Snapshot, error) { return f.Snapshot(), nil })
	k := &keptTalk{f: f, h: NewHub(nil, nil, newSeatTestSFU(t), nil, svc)}
	t.Cleanup(k.h.Close)
	t.Cleanup(func() { _ = k.h.SFU.Close() })
	k.talk = &core.ChannelInfo{ID: f.Channel(uuid.Nil), Type: core.ChannelTypeVoice}
	k.gone = k.client(auth.User{ID: uuid.New(), Username: "alice"}, "page")
	k.gone.sessionID = "session"
	k.h.enterVoice(k.gone, k.talk, groupJoin(false))
	if k.peer = k.gone.peer(); k.peer == nil {
		t.Fatal("no media connection after joining")
	}
	return k
}

func (k *keptTalk) client(u auth.User, tab string) *Client {
	c := testClient(k.h, u)
	c.setTab(tab)
	return c
}

func (k *keptTalk) isOpen() bool {
	return k.peer.PC.ConnectionState() != webrtc.PeerConnectionStateClosed
}

func (k *keptTalk) kept() int {
	k.h.mu.RLock()
	defer k.h.mu.RUnlock()
	return len(k.h.kept)
}

func TestMediaGoesOnWhileADroppedMembersSeatIsHeld(t *testing.T) {
	k := newKeptTalk(t)
	k.h.unregister(k.gone)
	if !k.isOpen() {
		t.Fatal("the media connection ended with the WebSocket")
	}

	back := k.client(k.gone.User, "page")
	k.h.enterVoice(back, k.talk, groupJoin(true))

	if back.peer() != k.peer || !k.isOpen() {
		t.Error("the page did not get its media connection back")
	}
	if got := sentEvents(t, back, events.WebrtcKept); len(got) != 1 {
		t.Errorf("the page was told %d times that its connection goes on", len(got))
	}
	k.h.leaveCurrentVoice(back)
	if k.isOpen() || k.kept() != 0 {
		t.Error("the media connection survived the member's leave")
	}
}

// The new WebSocket is often there before the server notices that the old one
// is dead. The page keeps its media all the same, and the end of the old
// WebSocket does not touch it.
func TestMediaGoesOnWhenTheOldWebSocketIsStillListed(t *testing.T) {
	k := newKeptTalk(t)
	back := k.client(k.gone.User, "page")

	k.h.enterVoice(back, k.talk, groupJoin(true))
	k.h.unregister(k.gone)

	if back.peer() != k.peer || !k.isOpen() || !seatedIn(back, k.talk.ID) {
		t.Error("the page lost its media connection or its seat")
	}
}

// The old WebSocket ends at the worst moment: the new one has the seat and the
// media connection already, but is not done with its join.
func TestTheOldWebSocketDoesNotTakeTheMediaBack(t *testing.T) {
	k := newKeptTalk(t)
	back := k.client(k.gone.User, "page")
	k.h.afterSeat = func() {
		k.h.afterSeat = nil
		k.h.unregister(k.gone)
	}

	k.h.enterVoice(back, k.talk, groupJoin(true))

	if back.peer() != k.peer || !k.isOpen() || k.kept() != 0 {
		t.Errorf("own connection %t, open %t, kept for nobody: %d", back.peer() == k.peer, k.isOpen(), k.kept())
	}
}

// signals is what c was told about its media connection, in order: "kept", or
// the text of an offer.
func signals(t *testing.T, c *Client) (out []string) {
	t.Helper()
	for len(c.send) > 0 {
		var ev struct {
			Type    string `json:"type"`
			Payload struct {
				SDP string `json:"sdp"`
			} `json:"payload"`
		}
		if err := json.Unmarshal(<-c.send, &ev); err != nil {
			t.Fatal(err)
		}
		switch ev.Type {
		case events.WebrtcKept:
			out = append(out, "kept")
		case events.WebrtcOffer:
			out = append(out, ev.Payload.SDP)
		}
	}
	return out
}

// Somebody comes in or shares a screen in the very moment in which a member is
// back, so the member's old media connection makes an offer. A page takes an
// offer before webrtc_kept for that of a new connection.
func TestAnOfferOfTheOldMediaConnectionReachesOnlyAPageThatGoesOnWithIt(t *testing.T) {
	const old = "offer of the old connection"
	for name, wasListed := range map[string]bool{"the old WebSocket is gone": false, "the old WebSocket is still listed": true} {
		for _, keep := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s, keeps %t", name, keep), func(t *testing.T) {
				k := newKeptTalk(t)
				link := k.gone.link()
				if !wasListed {
					k.h.unregister(k.gone)
				}
				back := k.client(k.gone.User, "page")
				k.h.afterSeat = func() {
					k.h.afterSeat = nil
					link.sendEvent(WebrtcOffer(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: old}))
				}

				k.h.enterVoice(back, k.talk, groupJoin(keep))

				got := signals(t, back)
				if keep && (len(got) < 2 || got[0] != "kept" || got[1] != old) {
					t.Errorf("the page got %q, want to hear first that its connection goes on", got)
				}
				if !keep && (slices.Contains(got, old) || slices.Contains(got, "kept")) {
					t.Errorf("a page that starts anew got %q", got)
				}
			})
		}
	}
}

// The server's end was lost while the page was away. The page cannot know, and
// asks to go on with it.
func TestAPageWhoseMediaConnectionWasLostMeanwhileGetsANewOne(t *testing.T) {
	k := newKeptTalk(t)
	k.h.unregister(k.gone)
	_ = k.peer.PC.Close()
	back := k.client(k.gone.User, "page")

	k.h.enterVoice(back, k.talk, groupJoin(true))

	if back.peer() == nil || back.peer() == k.peer || k.kept() != 0 {
		t.Error("the page got no new connection")
	}
	if slices.Contains(signals(t, back), "kept") {
		t.Error("the page was told that its connection goes on")
	}
}

// The connection is lost right after the page was told that it goes on. The page
// must not get another one it does not expect, but be told of the loss.
func TestAKeptMediaConnectionThatIsLostAtOnceIsNotReplacedInSilence(t *testing.T) {
	k := newKeptTalk(t)
	k.h.unregister(k.gone)
	back := k.client(k.gone.User, "page")
	k.h.afterSeat = func() {
		k.h.afterSeat = nil
		_ = k.peer.PC.Close()
	}

	k.h.enterVoice(back, k.talk, groupJoin(true))

	if back.peer() != nil && back.peer() != k.peer {
		t.Error("the page has a new connection and does not know")
	}
	if got := signals(t, back); len(got) == 0 || got[0] != "kept" {
		t.Fatalf("the page got %q", got)
	}
}

func TestOnlyThePageThatHasTheOtherEndGoesOnWithTheMedia(t *testing.T) {
	for name, join := range map[string]struct {
		tab  string
		mode joinMode
	}{
		"another tab":              {"other page", groupJoin(true)},
		"the page has given it up": {"page", groupJoin(false)},
	} {
		t.Run(name, func(t *testing.T) {
			k := newKeptTalk(t)
			k.h.unregister(k.gone)
			back := k.client(k.gone.User, join.tab)

			k.h.enterVoice(back, k.talk, join.mode)

			if back.peer() == nil || back.peer() == k.peer || k.kept() != 0 {
				t.Error("the join did not replace the media connection")
			}
			if k.isOpen() {
				t.Error("the old media connection is still open")
			}
			if got := sentEvents(t, back, events.WebrtcKept); len(got) != 0 {
				t.Error("the page was told that its connection goes on")
			}
		})
	}
}

// A dropped member is still heard, so whatever takes the right to be heard
// away has to reach the media, although there is no connection to kick.
func TestMediaOfADroppedMemberEndsWithTheRight(t *testing.T) {
	for name, revoke := range map[string]func(*keptTalk){
		"kicked from the Talk": func(k *keptTalk) { k.h.KickFromChannel(k.gone.User.ID, k.talk.ID) },
		"banned or removed":    func(k *keptTalk) { k.h.KickFromVoice(k.gone.User.ID) },
		"password changed":     func(k *keptTalk) { k.h.DisconnectUser(k.gone.User.ID) },
		"session signed out":   func(k *keptTalk) { k.h.DisconnectSession("session") },
		"Talk deleted":         func(k *keptTalk) { k.h.CloseVoiceChannel(k.talk.ID) },
		"loses Connect": func(k *keptTalk) {
			k.f.RoleOverwrite(true, k.talk.ID, k.f.EveryoneID(), 0, perm.Connect)
			k.h.Perms.Invalidate()
			k.h.PermissionsChanged([]uuid.UUID{k.gone.User.ID})
		},
	} {
		t.Run(name, func(t *testing.T) {
			k := newKeptTalk(t)
			k.h.unregister(k.gone)
			if !k.isOpen() || k.kept() != 1 {
				t.Fatal("no media connection was kept")
			}

			revoke(k)

			if k.isOpen() || k.kept() != 0 {
				t.Error("the media connection goes on")
			}
		})
	}
}

func TestADroppedMemberWhoLosesSpeakIsNotHeard(t *testing.T) {
	k := newKeptTalk(t)
	k.h.unregister(k.gone)
	k.f.RoleOverwrite(true, k.talk.ID, k.f.EveryoneID(), 0, perm.Speak)
	k.h.Perms.Invalidate()

	k.h.PermissionsChanged([]uuid.UUID{k.gone.User.ID})

	if !k.isOpen() || !k.peer.DeniedSources().Has(sfu.SourceAudio) {
		t.Errorf("open %t, denied %v; want an open connection without sound", k.isOpen(), k.peer.DeniedSources())
	}
}

// Talk power is taken from a speaker of a Stage whose connection is down.
func TestADroppedSpeakerWhoLosesTalkPowerIsNotHeard(t *testing.T) {
	k := newKeptTalk(t)
	k.f.Stage(k.talk.ID, true)
	k.h.Perms.Invalidate()
	key := voiceKey{k.gone.User.ID, k.talk.ID}
	k.h.stage.setGrant(key, true)
	k.h.refreshStageSeat(k.f.Snapshot(), key)
	if k.peer.DeniedSources().Has(sfu.SourceAudio) {
		t.Fatal("the speaker has no talk power to begin with")
	}
	k.h.unregister(k.gone)

	k.h.stage.setGrant(key, false)
	k.h.refreshStageSeat(k.f.Snapshot(), key)

	if !k.peer.DeniedSources().Has(sfu.SourceAudio) {
		t.Error("the member may still speak")
	}
}

// The page is gone while another tab of the member comes in: the seat is the
// other tab's, no held seat runs out, so nothing may wait for the page.
func TestNoMediaWaitsForAPageWhoseSeatAnotherTabHas(t *testing.T) {
	k := newKeptTalk(t)
	other := k.client(k.gone.User, "other page")
	k.h.afterSeat = func() {
		k.h.afterSeat = nil
		k.h.unregister(k.gone)
		if k.isOpen() || k.kept() != 0 {
			t.Errorf("open %t, %d kept", k.isOpen(), k.kept())
		}
	}

	k.h.enterVoice(other, k.talk, groupJoin(false))

	if other.peer() == nil {
		t.Error("the other tab has no media connection")
	}
}

// The clean-up of a dropped connection panics after its media was kept, while
// another connection holds the seat. Signing out somebody else must not trip
// over what is left.
func TestMediaOfAHalfCleanedUpConnectionHoldsNobodyUp(t *testing.T) {
	k := newKeptTalk(t)
	link := k.gone.link()
	if !k.h.keepMedia(voiceKey{k.gone.User.ID, k.talk.ID}, k.gone, link) {
		t.Fatal("no media connection was kept")
	}
	k.h.endMedia(k.gone, k.talk.ID, link) // what releaseSeat does then

	k.h.DisconnectUser(uuid.New())

	if k.isOpen() {
		t.Error("the media connection goes on")
	}
}

// A connection that the server ended itself keeps nothing.
func TestMediaEndsWithASignOutAtOnce(t *testing.T) {
	k := newKeptTalk(t)
	k.h.DisconnectUser(k.gone.User.ID)
	k.h.unregister(k.gone) // what the closed socket's read loop does

	if k.isOpen() || k.kept() != 0 {
		t.Error("the media connection survived the sign-out")
	}
}

func TestMediaEndsWithTheHeldSeat(t *testing.T) {
	k := newKeptTalk(t)
	k.h.VoiceGrace = 100 * time.Millisecond

	k.h.unregister(k.gone)

	waitUntil(t, func() bool { return !k.isOpen() })
	if k.kept() != 0 || inRoom(k.h, k.talk.ID, k.gone.User.ID) {
		t.Error("the member is still listed")
	}
}
