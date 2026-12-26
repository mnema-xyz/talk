package ws

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/perm/permtest"
	"github.com/mnema-xyz/talk/v4/internal/sfu"
)

// doorBook is the guests' door as the hub sees it. It writes down what it is told.
type doorBook struct {
	uuidAuth
	mu    sync.Mutex
	noise int // what the links may still make
	moves int // how often their guests may still join or leave
	left  []uuid.UUID
	ended map[uuid.UUID]string
	// ending runs before an ending is noted.
	ending func(id uuid.UUID)
}

func (d *doorBook) AuthenticateRequest(r *http.Request) (*auth.User, int, error) {
	u, tv, err := d.uuidAuth.AuthenticateRequest(r)
	if err == nil {
		u.IsGuest, u.DisplayName = true, "Max"
	}
	return u, tv, err
}

func (d *doorBook) SessionClaims(*http.Request) (string, time.Time) { return "", time.Time{} }
func (d *doorBook) GuestAlive(context.Context, uuid.UUID, int) (bool, error) {
	return true, nil
}

func (d *doorBook) GuestsLeft(_ context.Context, ids ...uuid.UUID) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.left = append(d.left, ids...)
}

func (d *doorBook) MayMove(uuid.UUID) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.moves == 0 {
		return errors.New("too often")
	}
	d.moves--
	return nil
}

func (d *doorBook) MakeNoise(uuid.UUID) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.noise == 0 {
		return errors.New("too loud")
	}
	d.noise--
	return nil
}

func (d *doorBook) EndSoon(why string, ids ...uuid.UUID) {
	for _, id := range ids {
		if d.ending != nil {
			d.ending(id)
		}
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, id := range ids {
		d.ended[id] = why
	}
}

func (d *doorBook) endings() map[uuid.UUID]string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return maps.Clone(d.ended)
}

// guestTalk is a hub with one Talk, a member in it and whoever comes over the
// link of a host.
type guestTalk struct {
	t      *testing.T
	h      *Hub
	f      *permtest.Fixture
	door   *doorBook
	ch     *core.ChannelInfo
	host   uuid.UUID
	link   perm.GuestLink
	member *Client
}

func newGuestTalk(t *testing.T) *guestTalk {
	t.Helper()
	k := &guestTalk{t: t, f: permtest.NewFixture(), door: &doorBook{noise: 1000, moves: 1000, ended: map[uuid.UUID]string{}}, host: uuid.New()}
	k.ch = &core.ChannelInfo{ID: k.f.Channel(uuid.Nil), Type: core.ChannelTypeVoice}
	k.link = perm.GuestLink{ID: uuid.New(), Kind: perm.GuestTalk, Channel: k.ch.ID, Creator: k.host}
	k.h = NewHub(nil, nil, nil, nil, k.f.Service())
	k.h.Guests = k.door
	t.Cleanup(k.h.Close)
	k.member = testClient(k.h, auth.User{ID: uuid.New(), Username: "anna", DisplayName: "Anna"})
	return k
}

func (k *guestTalk) guest() *Client { return k.connect(k.f.GuestOver(k.link)) }

func (k *guestTalk) connect(id uuid.UUID) *Client {
	k.t.Helper()
	k.h.Perms.Invalidate()
	c := newClient(k.h, nil, auth.User{ID: id, Username: "guest-" + id.String()[:8], DisplayName: "Max", IsGuest: true}, 0)
	c.send = make(chan []byte, 1024)
	var ok bool
	if c.visit, ok = k.h.visitOf(k.door, id); !ok {
		k.t.Fatal("the guest is nowhere")
	}
	k.h.register(c)
	return c
}

func (k *guestTalk) states(c *Client) (out []wire.GuestState) {
	for len(c.send) > 0 {
		var ev struct {
			Type    string
			Payload json.RawMessage
		}
		if err := json.Unmarshal(<-c.send, &ev); err != nil {
			k.t.Fatal(err)
		}
		if ev.Type == events.GuestState {
			var st wire.GuestState
			if err := json.Unmarshal(ev.Payload, &st); err != nil {
				k.t.Fatal(err)
			}
			out = append(out, st)
		}
	}
	return out
}

func TestAGuestIsNeitherOnlineNorShownToAnybody(t *testing.T) {
	k := newGuestTalk(t)
	drainTypes(t, k.member)
	max := k.guest()
	second := k.connect(max.User.ID)
	if got := drainTypes(t, k.member); len(got) != 0 {
		t.Errorf("a member hears of the guest's coming: %v", got)
	}
	id := max.User.ID
	if n := k.h.OnlineCount(); n != 1 || len(k.h.OnlineUserIDs()) != 1 || len(k.h.presenceSnapshot()) != 1 {
		t.Errorf("%d online, status %v", n, k.h.presenceSnapshot())
	}
	if st := k.h.Stats(); st.OnlineUsers != 1 || st.Sessions != 1 || st.Connections != 3 {
		t.Errorf("the statistics count guests: %+v", st)
	}
	k.h.SetPresence(id, auth.PresenceDND)
	k.h.unregister(max)
	if len(k.door.left) != 0 {
		t.Error("the guest left although another page of theirs is connected")
	}
	k.h.unregister(second)
	if got := drainTypes(t, k.member); len(got) != 0 || len(k.door.left) != 1 || k.door.left[0] != id {
		t.Errorf("after they left members heard %v, the door %v", got, k.door.left)
	}
	if n := len(k.h.guests) + len(k.h.online) + len(k.h.active) + len(k.h.profiles); n != 3 { // the member's three
		t.Errorf("the hub holds %d entries", n)
	}
}

func TestAGuestHearsAtOnceWhatTheyMayDoAndWhenThatChanges(t *testing.T) {
	k := newGuestTalk(t)
	max := k.guest()
	if got := k.states(max); len(got) != 1 || got[0] != (wire.GuestState{CanWrite: true, CanReact: true, CanSpeak: true}) {
		t.Fatalf("told at the start: %+v", got)
	}
	k.h.PermissionsChanged([]uuid.UUID{uuid.New()}) // nothing of theirs
	k.f.Timeout(max.User.ID, time.Now().Add(time.Hour), "")
	k.h.Perms.Changed([]uuid.UUID{uuid.New()}) // names somebody else, and still concerns every guest
	if got := k.states(max); len(got) != 1 || got[0] != (wire.GuestState{}) {
		t.Errorf("told in a timeout: %+v", got)
	}
}

// The host loses the right, and nobody names their guests.
func TestTheGuestsAreOutWhenTheirHostMayNotShareAnyMore(t *testing.T) {
	k := newGuestTalk(t)
	k.h.joinVoice(k.member, k.ch)
	max, mia := k.guest(), k.guest()
	k.h.joinVoice(max, k.ch)
	k.h.joinVoice(mia, k.ch)
	k.h.unregister(mia) // only her seat is left, held for her return
	k.states(max)

	k.f.Timeout(k.host, time.Now().Add(time.Hour), "")
	k.h.Perms.Changed([]uuid.UUID{k.host})

	if inRoom(k.h, k.ch.ID, max.User.ID) || inRoom(k.h, k.ch.ID, mia.User.ID) || !inRoom(k.h, k.ch.ID, k.member.User.ID) {
		t.Error("the seats are not right")
	}
	if got := k.states(max); len(got) != 1 || got[0] != (wire.GuestState{Ended: wire.GuestOver}) {
		t.Errorf("the guest is told %+v", got)
	}
	if got := k.door.endings(); got[max.User.ID] != wire.GuestOver {
		t.Errorf("the door is told %v", got)
	}
}

func TestAnEndedGuestIsSentNothingAndHeardNoMore(t *testing.T) {
	k := newGuestTalk(t)
	k.h.joinVoice(k.member, k.ch)
	max := k.guest()
	k.h.joinVoice(max, k.ch)
	drainTypes(t, max)
	k.h.EndGuest(max.User.ID, wire.GuestRemoved)
	k.h.EndGuest(max.User.ID, wire.GuestLinkClosed) // a second end tells nothing new
	if got := drainTypes(t, max); len(got) != 1 || got[0] != events.GuestState {
		t.Fatalf("at the end the guest is sent %v", got)
	}
	k.h.SendToUsers([]uuid.UUID{max.User.ID}, wire.Pong{})
	k.h.BroadcastChannel(k.ch.ID, wire.VoiceSpeaking{ChannelID: k.ch.ID})
	max.SendEvent(wire.Kicked{})
	k.h.joinVoice(max, k.ch)
	if got := drainTypes(t, max); len(got) != 0 || inRoom(k.h, k.ch.ID, max.User.ID) {
		t.Errorf("after the end: sent %v, seated %t", got, inRoom(k.h, k.ch.ID, max.User.ID))
	}
	if !max.dispatchFrame(&eventBudget{}, []byte(`{"type":"ping","payload":{"t":1}}`)) || len(max.send) != 0 {
		t.Error("an ended guest is answered")
	}
}

func TestAGuestEntersNoOtherTalkAndLearnsNothingAboutIt(t *testing.T) {
	k := newGuestTalk(t)
	other := k.f.Channel(uuid.Nil)
	max := k.guest()
	drainTypes(t, max)
	for name, ch := range map[string]uuid.UUID{"another Talk": other, "none": uuid.New()} {
		sendEvent(max, events.ClientVoiceJoin, map[string]any{"channel_id": ch, "media": mediaProtocol, "tab": "t"})
		raw, ok := nextEventOf(max, events.VoiceKicked, time.Second)
		var kick wire.VoiceKicked
		if !ok || json.Unmarshal(raw, &kick) != nil || kick != (wire.VoiceKicked{ChannelID: ch, Reason: "missing_permission"}) {
			t.Errorf("%s: %s", name, raw)
		}
	}
}

func TestTheGuestsOfALinkShareWhatOthersHearOfThem(t *testing.T) {
	k := newGuestTalk(t)
	k.h.joinVoice(k.member, k.ch)
	max, mia := k.guest(), k.guest()
	k.h.joinVoice(max, k.ch)
	k.h.joinVoice(mia, k.ch)
	drainTypes(t, k.member)
	k.door.noise = 2
	sendEvent(max, events.ClientTalkReaction, map[string]any{"emoji": "👏"})
	sendEvent(mia, events.ClientTyping, map[string]any{"channel_id": k.ch.ID})
	sendEvent(mia, events.ClientTalkReaction, map[string]any{"emoji": "👏"})
	sendEvent(max, events.ClientTyping, map[string]any{"channel_id": k.ch.ID})
	if got := drainTypes(t, k.member); len(got) != 2 {
		t.Errorf("members heard %v, want the first two", got)
	}
	// Joining and leaving has a share of its own. When that is used up a leave
	// is honoured all the same, and a join is not.
	k.door.moves = 0
	sendEvent(max, events.ClientVoiceLeave, map[string]any{"channel_id": k.ch.ID})
	if inRoom(k.h, k.ch.ID, max.User.ID) {
		t.Error("the guest could not leave")
	}
	drainTypes(t, max)
	sendEvent(max, events.ClientVoiceJoin, map[string]any{"channel_id": k.ch.ID, "media": mediaProtocol, "tab": "t"})
	if raw, ok := nextEventOf(max, events.VoiceKicked, time.Second); !ok || string(raw) != `{"channel_id":"`+k.ch.ID.String()+`","reason":"voice_busy"}` {
		t.Errorf("a join without anything left: %s", raw)
	}
}

func TestAGuestHasHalfOfAMembersBudgetAndTwoConnections(t *testing.T) {
	k := newGuestTalk(t)
	max := k.guest()
	now := time.Now()
	allowed := func(c *Client, kind string) (n int) {
		b := eventBudget{weight: c.weight()}
		for b.allowEvent(kind, 10, now) {
			n++
		}
		return n
	}
	for _, kind := range []string{events.ClientVoiceSpeaking, events.ClientWebrtcCandidate} {
		if g, m := allowed(max, kind), allowed(k.member, kind); g*2 != m {
			t.Errorf("%s: a guest may send %d a second, a member %d", kind, g, m)
		}
	}
	var u userBudgets
	n := 0
	for u.allowEvent(max.User.ID, events.ClientMediaBeat, 10, max.weight(), now) {
		n++
	}
	if n != maxGroupPerSec/2 {
		t.Errorf("a guest may send %d messages of the media group a second", n)
	}
	k.connect(max.User.ID)
	third := newClient(k.h, nil, max.User, 0)
	third.visit = max.visit
	if ok, evicted := k.h.registerPending(third); !ok || len(evicted) != 1 || evicted[0] != max {
		t.Errorf("a third connection of a guest sends away %d", len(evicted))
	}
}

func TestAGuestMayTypeAtTheirPlaceOnly(t *testing.T) {
	k := newGuestTalk(t)
	chat, elsewhere := k.f.Channel(uuid.Nil), k.f.Channel(uuid.Nil)
	id, _ := k.f.GuestIn(perm.GuestChat, chat, k.host)
	max := k.connect(id)
	drainTypes(t, k.member)
	sendEvent(max, events.ClientTyping, map[string]any{"channel_id": elsewhere})
	if got := drainTypes(t, k.member); len(got) != 0 {
		t.Errorf("typing elsewhere reached a member: %v", got)
	}
	sendEvent(max, events.ClientTyping, map[string]any{"channel_id": chat})
	if got := drainTypes(t, k.member); len(got) != 1 || got[0] != events.Typing {
		t.Errorf("a member sees %v", got)
	}
}

func TestAGuestPublishesNoCameraAndNoScreen(t *testing.T) {
	k := newGuestTalk(t)
	max := k.guest()
	want := sfu.SourceSet(0).With(sfu.SourceScreen).With(sfu.SourceScreenAudio).With(sfu.SourceCamera)
	if got := max.mediaDenied(k.f.Snapshot(), k.ch.ID); got != want {
		t.Errorf("denied %b, want %b", got, want)
	}
}

// Guests may be without a member only for a while, and going out and in again
// buys no more of it.
func TestGuestsWhoAreLeftAloneAreOut(t *testing.T) {
	k := newGuestTalk(t)
	k.h.GuestsAlone = 150 * time.Millisecond
	k.h.joinVoice(k.member, k.ch)
	max, mia, ben := k.guest(), k.guest(), k.guest()
	k.h.joinVoice(max, k.ch)
	k.h.joinVoice(mia, k.ch)
	time.Sleep(2 * k.h.GuestsAlone)
	if len(k.door.endings()) != 0 {
		t.Fatal("ended beside a member")
	}

	k.h.leaveCurrentVoice(k.member)
	k.h.leaveCurrentVoice(max)
	k.h.joinVoice(max, k.ch)
	waitUntil(t, func() bool { return !inRoom(k.h, k.ch.ID, max.User.ID) && !inRoom(k.h, k.ch.ID, mia.User.ID) })
	if got := k.door.endings(); len(got) != 2 || got[max.User.ID] != wire.GuestAlone || got[mia.User.ID] != wire.GuestAlone {
		t.Errorf("ended: %v", got)
	}
	if got := k.states(mia); got[len(got)-1] != (wire.GuestState{Ended: wire.GuestAlone}) {
		t.Errorf("told %+v", got)
	}

	// Somebody else of the link gets no seat, until a member is back.
	drainTypes(t, ben)
	k.h.joinVoice(ben, k.ch)
	if raw, ok := nextEventOf(ben, events.VoiceKicked, time.Second); !ok || string(raw) != `{"channel_id":"`+k.ch.ID.String()+`","reason":"nobody_here"}` {
		t.Errorf("a guest joins an empty Talk: %s", raw)
	}
	k.h.joinVoice(k.member, k.ch)
	k.h.joinVoice(ben, k.ch)
	if !inRoom(k.h, k.ch.ID, ben.User.ID) {
		t.Error("the guest is refused although a member is there")
	}
}

func TestAMemberWhoComesBackInTimeKeepsTheGuests(t *testing.T) {
	k := newGuestTalk(t)
	k.h.GuestsAlone = 300 * time.Millisecond
	max := k.guest()
	k.h.joinVoice(max, k.ch) // as after a restart: the guest is back first
	k.h.joinVoice(k.member, k.ch)
	k.h.unregister(k.member) // the line drops: the seat is held, so there is a member
	time.Sleep(2 * k.h.GuestsAlone)
	if len(k.door.endings()) != 0 || !inRoom(k.h, k.ch.ID, max.User.ID) {
		t.Errorf("the guest was ended: %v", k.door.endings())
	}
	k.h.CloseVoiceChannel(k.ch.ID)
	if len(k.h.alone) != 0 {
		t.Error("the hub remembers a Talk that is gone")
	}
}

// Somebody who was a guest once has the id of one, and is a member all the same.
func TestTheEndOfAGuestDoesNotTouchAMember(t *testing.T) {
	k := newGuestTalk(t)
	former := testClient(k.h, auth.User{ID: perm.NewGuestID(), Username: "max", DisplayName: "Max"})
	k.h.voice[k.ch.ID] = map[uuid.UUID]auth.User{former.User.ID: former.User}
	drainTypes(t, former)
	k.h.EndGuest(former.User.ID, wire.GuestRemoved)
	if got := drainTypes(t, former); len(got) != 0 || former.ending.Load() || !inRoom(k.h, k.ch.ID, former.User.ID) {
		t.Errorf("sent %v, mute %t, seated %t", got, former.ending.Load(), inRoom(k.h, k.ch.ID, former.User.ID))
	}
}

func TestAGuestIsOutWhenTheLastMemberLeavesAndNobodyMoves(t *testing.T) {
	k := newGuestTalk(t)
	k.h.GuestsAlone = 100 * time.Millisecond
	k.h.joinVoice(k.member, k.ch)
	max := k.guest()
	k.h.joinVoice(max, k.ch)
	k.h.leaveCurrentVoice(k.member)
	waitUntil(t, func() bool { return k.door.endings()[max.User.ID] == wire.GuestAlone })
}

func TestWhatIsNotOnTheListOfAGuestIsNotLookedAt(t *testing.T) {
	k := newGuestTalk(t)
	max := k.guest()
	for _, c := range []*Client{max, k.member} {
		c.dispatchFrame(&eventBudget{}, []byte(`{"type":"presence_idle","payload":{"idle":true}}`))
	}
	if max.idle || !k.member.idle {
		t.Errorf("idle: the guest %t, the member %t", max.idle, k.member.idle)
	}
}

func TestAServerThatStopsNotesThatItsGuestsWereThere(t *testing.T) {
	k := newGuestTalk(t)
	max := k.guest()
	k.h.Close()
	if len(k.door.left) != 1 || k.door.left[0] != max.User.ID {
		t.Errorf("noted: %v", k.door.left)
	}
}

// The end of a visit is noted before the guest hears of it: a page that may
// sign up could answer the notice with that.
func TestAnEndingIsNotedBeforeTheGuestIsTold(t *testing.T) {
	for name, end := range map[string]func(k *guestTalk, c *Client){
		"left alone": func(k *guestTalk, _ *Client) {
			k.h.mu.RLock()
			a := k.h.alone[k.ch.ID]
			k.h.mu.RUnlock()
			k.h.endAlone(k.ch.ID, a)
		},
		"no rights any more": func(k *guestTalk, c *Client) {
			k.f.Timeout(k.host, time.Now().Add(time.Hour), "")
			k.h.Perms.Invalidate()
			k.h.checkGuest(c)
		},
	} {
		t.Run(name, func(t *testing.T) {
			k := newGuestTalk(t)
			max := k.guest()
			k.h.joinVoice(max, k.ch)
			noted := false
			k.door.ending = func(uuid.UUID) {
				noted = true
				if max.ending.Load() {
					t.Error("the guest was told first")
				}
			}
			end(k, max)
			if !noted || !max.ending.Load() {
				t.Errorf("noted: %t, told: %t", noted, max.ending.Load())
			}
		})
	}
}
