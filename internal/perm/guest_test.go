package perm_test

import (
	"testing"
	"time"

	"github.com/google/uuid"
	. "github.com/mnema-xyz/talk/v4/internal/perm"
)

// guestWorld is an open Talk, a chat and a forum, a creator who may share them
// and one guest of each.
type guestWorld struct {
	st                         State
	creator, talk, chat, forum uuid.UUID
	post                       uuid.UUID
	inTalk, inChat, inPost     uuid.UUID
}

func newGuestWorld(since time.Time) *guestWorld {
	everyone := uuid.New()
	w := &guestWorld{creator: uuid.New(), talk: uuid.New(), chat: uuid.New(), forum: uuid.New(), post: uuid.New(),
		inTalk: NewGuestID(), inChat: NewGuestID(), inPost: NewGuestID()}
	link := func(kind GuestKind, ch, post uuid.UUID) GuestVisit {
		return GuestVisit{Since: since, Link: GuestLink{ID: uuid.New(), Kind: kind, Channel: ch, Post: post, Creator: w.creator}}
	}
	w.st = State{EveryoneID: everyone, Everyone: DefaultEveryone,
		Roles:      map[uuid.UUID]Role{everyone: {ID: everyone, Everyone: true, Permissions: DefaultEveryone}},
		ChannelCat: map[uuid.UUID]uuid.UUID{w.talk: uuid.Nil, w.chat: uuid.Nil, w.forum: uuid.Nil},
		Stages:     map[uuid.UUID]bool{}, ChannelOv: map[uuid.UUID]Scope{}, Timeouts: map[uuid.UUID]Timeout{},
		LinkKinds:  map[uuid.UUID]GuestKind{w.talk: GuestTalk, w.chat: GuestChat, w.forum: GuestPost},
		GuestsOpen: GuestsOpen{Talk: true, Chat: true, Post: true},
		Guests: map[uuid.UUID]GuestVisit{w.inTalk: link(GuestTalk, w.talk, uuid.Nil),
			w.inChat: link(GuestChat, w.chat, uuid.Nil), w.inPost: link(GuestPost, w.forum, w.post)},
		Joined: map[uuid.UUID]time.Time{}}
	return w
}

func (w *guestWorld) snap() *Snapshot { return NewSnapshot(w.st, time.Now()) }

func (w *guestWorld) hide(ch uuid.UUID) {
	w.st.ChannelOv[ch] = Scope{Roles: map[uuid.UUID]AllowDeny{w.st.EveryoneID: {Deny: ViewChannel}},
		Members: map[uuid.UUID]AllowDeny{w.creator: {Allow: ViewChannel}}}
}

func TestAGuestHoldsTheLittleTheirLinkGives(t *testing.T) {
	w := newGuestWorld(time.Now())
	s := w.snap()
	write := ViewChannel | SendMessages | AddReactions
	for _, tc := range []struct {
		name      string
		guest, at uuid.UUID
		rights    Set
		inChannel Set
	}{
		{"Talk", w.inTalk, w.talk, write | Connect | Speak, write | Connect | Speak},
		{"chat", w.inChat, w.chat, write, 0},
		{"post", w.inPost, w.forum, write, 0},
	} {
		if _, p, ok := s.Guest(tc.guest); !ok || p != tc.rights {
			t.Errorf("%s: rights %b %v, want %b", tc.name, p, ok, tc.rights)
		}
		if p := s.Channel(Subject{ID: tc.guest}, tc.at); p != tc.inChannel {
			t.Errorf("%s: Channel = %b, want %b", tc.name, p, tc.inChannel)
		}
		if p := s.Global(Subject{ID: tc.guest}); p != 0 {
			t.Errorf("%s: a guest holds %b server-wide", tc.name, p)
		}
	}
	if p := s.Channel(Subject{ID: w.inTalk}, w.chat); p != 0 {
		t.Errorf("the guest of the Talk holds %b in another channel", p)
	}
}

func TestAnIDWithTheMarkIsNobodyUntilItIsKnownAsAMember(t *testing.T) {
	w := newGuestWorld(time.Now())
	max := Subject{ID: NewGuestID()}
	if !WasGuest(max.ID) || WasGuest(uuid.New()) {
		t.Fatal("the mark in the id does not tell guests from members")
	}
	if p := w.snap().Global(max) | w.snap().Channel(max, w.chat); p != 0 {
		t.Fatalf("an unknown guest id holds %b", p)
	}
	w.st.FormerGuests = map[uuid.UUID]bool{max.ID: true}
	if p := w.snap().Global(max); p != DefaultEveryone {
		t.Fatalf("a guest who became a member holds %b, want what @everyone holds", p)
	}
}

func TestGuestsAreOutTheMomentTheirLinkCouldNotBeMade(t *testing.T) {
	for name, change := range map[string]func(*guestWorld){
		"scopes shut":          func(w *guestWorld) { w.st.GuestsOpen = GuestsOpen{} },
		"guests switched off":  func(w *guestWorld) { w.st.GuestLinksOff = true },
		"only invite managers": func(w *guestWorld) { w.st.GuestLinksManagersOnly = true },
		"the Talk is hidden":   func(w *guestWorld) { w.hide(w.talk) },
		"hidden, the creator manages channels, the link was not made for it": func(w *guestWorld) {
			w.st.GuestsOpen.Hidden = true
			w.hide(w.talk)
			w.st.Owners = map[uuid.UUID]bool{w.creator: true}
		},
		"the Talk is a Stage": func(w *guestWorld) { w.st.Stages[w.talk] = true },
		"the Talk is a lobby": func(w *guestWorld) { delete(w.st.LinkKinds, w.talk) },
		"the creator is in timeout": func(w *guestWorld) {
			w.st.Timeouts[w.creator] = Timeout{Until: time.Now().Add(time.Hour)}
		},
		"the creator is banned or disabled": func(w *guestWorld) { w.st.Inactive = map[uuid.UUID]bool{w.creator: true} },
		"the creator is a guest": func(w *guestWorld) {
			v := w.st.Guests[w.inTalk]
			v.Link.Creator = w.inTalk
			w.st.Guests[w.inTalk] = v
		},
	} {
		t.Run(name, func(t *testing.T) {
			w := newGuestWorld(time.Now())
			if _, _, ok := w.snap().Guest(w.inTalk); !ok {
				t.Fatal("control: the guest is not there to begin with")
			}
			change(w)
			if _, p, ok := w.snap().Guest(w.inTalk); ok || w.snap().Channel(Subject{ID: w.inTalk}, w.talk) != 0 {
				t.Fatalf("the guest still holds %b", p)
			}
		})
	}
}

// A timeout leaves Manage invites and reading alone, which is all a chat link
// needs; a Talk link would fail for want of Connect.
func TestManageInvitesDoesNotLetAMemberShareWhoMayNotActForNow(t *testing.T) {
	for name, change := range map[string]func(*guestWorld){
		"in timeout":          func(w *guestWorld) { w.st.Timeouts[w.creator] = Timeout{Until: time.Now().Add(time.Hour)} },
		"new rules to accept": func(w *guestWorld) { w.st.RulesVersion = 1 },
	} {
		w := newGuestWorld(time.Now())
		w.st.Everyone |= CreateInvites
		if _, _, ok := w.snap().Guest(w.inChat); !ok {
			t.Fatal("control: the guest is not there to begin with")
		}
		change(w)
		if _, p, ok := w.snap().Guest(w.inChat); ok {
			t.Errorf("%s: the guest of the chat still holds %b", name, p)
		}
	}
}

func TestAHiddenTalkIsSharedOnlyByWhoManagesItAndByALinkMadeForIt(t *testing.T) {
	w := newGuestWorld(time.Now())
	w.hide(w.talk)
	w.st.GuestsOpen.Hidden = true
	v := w.st.Guests[w.inTalk]
	v.Link.Hidden = true
	w.st.Guests[w.inTalk] = v
	if w.snap().MayShare(Subject{ID: w.creator}, v.Link) {
		t.Fatal("a member who only sees the hidden Talk may share it")
	}
	w.st.Owners = map[uuid.UUID]bool{w.creator: true}
	if _, p, ok := w.snap().Guest(w.inTalk); !ok || !p.Has(ViewChannel|Connect|Speak) {
		t.Fatalf("the guest let into the hidden Talk holds %b %v", p, ok)
	}
	w.st.GuestsOpen.Hidden = false
	if _, _, ok := w.snap().Guest(w.inTalk); ok {
		t.Fatal("hidden channels are shut, the guest is still there")
	}
}

func TestAGuestWaitsLikeANewMember(t *testing.T) {
	now := time.Now()
	defer SetClock(func() time.Time { return now })()
	w := newGuestWorld(now)
	w.st.NewMember = NewMemberRules{Write: 10 * time.Minute, Speak: 10 * time.Minute}
	w.st.Joined[w.creator], w.st.Joined[w.inTalk] = now.Add(-time.Hour), now
	if _, p, _ := w.snap().Guest(w.inTalk); p != ViewChannel|Connect|AddReactions {
		t.Fatalf("during the wait a guest holds %b", p)
	}
	now = now.Add(10 * time.Minute)
	if _, p, _ := w.snap().Guest(w.inTalk); !p.Has(SendMessages | Speak) {
		t.Fatalf("after the wait a guest holds %b", p)
	}
}

func TestATimeoutSilencesAGuestAndNewRulesDoNot(t *testing.T) {
	w := newGuestWorld(time.Now())
	w.st.RulesVersion, w.st.RulesAccepted = 2, map[uuid.UUID]int{w.creator: 2, w.inTalk: 1}
	if s := w.snap(); s.RulesPending(w.inTalk) || !s.Channel(Subject{ID: w.inTalk}, w.talk).Has(Speak) {
		t.Fatal("rules changed during the visit silenced the guest")
	}
	w.st.Timeouts[w.inTalk] = Timeout{Until: time.Now().Add(time.Hour)}
	if p := w.snap().Channel(Subject{ID: w.inTalk}, w.talk); p != ViewChannel {
		t.Fatalf("a guest in timeout holds %b", p)
	}
}

func TestAGuestSeesOnlyTheMessagesOfTheirPlace(t *testing.T) {
	since := time.Date(2026, 12, 25, 20, 0, 0, 0, time.UTC)
	before, after := since.Add(-time.Minute), since.Add(time.Minute)
	ch, post, other := uuid.New(), uuid.New(), uuid.New()
	id := uuid.New()
	for _, tc := range []struct {
		name string
		m    SeenMessage
		chat bool
		post bool
	}{
		{"new message", SeenMessage{ID: id, Channel: ch, CreatedAt: after}, true, false},
		{"written before", SeenMessage{ID: id, Channel: ch, CreatedAt: before}, false, false},
		{"no time known", SeenMessage{ID: id, Channel: ch}, false, false},
		{"new answer in a thread", SeenMessage{ID: id, Channel: ch, Parent: other, CreatedAt: after}, false, false},
		{"the post", SeenMessage{ID: post, Channel: ch, CreatedAt: before}, false, true},
		{"old answer in the post", SeenMessage{ID: id, Channel: ch, Parent: post, CreatedAt: before}, false, true},
		{"another channel", SeenMessage{ID: post, Channel: other, Parent: post, CreatedAt: after}, false, false},
	} {
		for _, k := range []GuestKind{GuestTalk, GuestChat} {
			if got := (GuestVisit{Since: since, Link: GuestLink{Kind: k, Channel: ch}}).Sees(tc.m); got != tc.chat {
				t.Errorf("%s: the guest of a %s sees it: %v", tc.name, k, got)
			}
		}
		if got := (GuestVisit{Since: since, Link: GuestLink{Kind: GuestPost, Channel: ch, Post: post}}).Sees(tc.m); got != tc.post {
			t.Errorf("%s: the guest of the post sees it: %v", tc.name, got)
		}
		if (GuestVisit{}).Sees(tc.m) || (GuestVisit{Link: GuestLink{Kind: GuestPost, Channel: ch}}).Sees(tc.m) {
			t.Errorf("%s: a guest without a place sees it", tc.name)
		}
	}
}
