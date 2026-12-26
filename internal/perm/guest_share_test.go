package perm_test

import (
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	. "github.com/mnema-xyz/talk/v4/internal/perm"
)

func shareStatus(err error) int {
	var api *httpx.APIError
	if errors.As(err, &api) {
		return api.Status
	}
	return 0
}

// Every reason for which MayShare says no has an answer the member can read,
// and a channel they do not see answers like one that does not exist.
func TestARefusedGuestLinkSaysWhy(t *testing.T) {
	everyone := func(p Set) func(*guestWorld) {
		return func(w *guestWorld) {
			w.st.Everyone = p
			w.st.Roles[w.st.EveryoneID] = Role{ID: w.st.EveryoneID, Everyone: true, Permissions: p}
		}
	}
	for name, tc := range map[string]struct {
		change func(*guestWorld)
		status int
	}{
		"nothing in the way": {func(*guestWorld) {}, 0},
		"unknown channel":    {func(w *guestWorld) { delete(w.st.ChannelCat, w.talk) }, 404},
		"unknown to the Owner": {func(w *guestWorld) {
			w.st.Owners = map[uuid.UUID]bool{w.creator: true}
			delete(w.st.ChannelCat, w.talk)
			delete(w.st.LinkKinds, w.talk)
		}, 404},
		"hidden from the member": {func(w *guestWorld) { w.hide(w.talk); w.creator = uuid.New() }, 404},
		"hidden channels shut":   {func(w *guestWorld) { w.hide(w.talk) }, 404},
		"hidden, open, but not theirs to manage": {func(w *guestWorld) {
			w.st.GuestsOpen.Hidden = true
			w.hide(w.talk)
		}, 403},
		"this kind is shut":    {func(w *guestWorld) { w.st.GuestsOpen.Talk = false }, 404},
		"switched off":         {func(w *guestWorld) { w.st.GuestLinksOff = true }, 403},
		"only invite managers": {func(w *guestWorld) { w.st.GuestLinksManagersOnly = true }, 403},
		"may not invite":       {everyone(DefaultEveryone &^ CreateMemberInvites), 403},
		"may not connect":      {everyone(DefaultEveryone &^ Connect), 403},
		"Manage invites is enough": {func(w *guestWorld) {
			everyone(DefaultEveryone&^CreateMemberInvites | CreateInvites)(w)
			w.st.GuestLinksManagersOnly = true
		}, 0},
		"a Stage":              {func(w *guestWorld) { w.st.Stages[w.talk] = true }, 400},
		"a lobby":              {func(w *guestWorld) { delete(w.st.LinkKinds, w.talk) }, 400},
		"in timeout":           {func(w *guestWorld) { w.st.Timeouts[w.creator] = Timeout{Until: time.Now().Add(time.Hour)} }, 403},
		"new rules unaccepted": {func(w *guestWorld) { w.st.RulesVersion = 2 }, 403},
		"a manager in timeout": {func(w *guestWorld) {
			everyone(DefaultEveryone | CreateInvites)(w)
			w.st.Timeouts[w.creator] = Timeout{Until: time.Now().Add(time.Hour)}
		}, 403},
		"banned meanwhile": {func(w *guestWorld) { w.st.Inactive = map[uuid.UUID]bool{w.creator: true} }, 403},
	} {
		w := newGuestWorld(time.Now())
		tc.change(w)
		s, sub := w.snap(), Subject{ID: w.creator}
		link := s.NewGuestLink(sub, w.talk, uuid.Nil)
		err := s.ShareRefusal(sub, link)
		if shareStatus(err) != tc.status || (err == nil) != s.MayShare(sub, link) {
			t.Errorf("%s: %v (may share: %v), want status %d", name, err, s.MayShare(sub, link), tc.status)
		}
		// Whether a channel is there must not show in the words either.
		if unseen := !s.Channel(sub, w.talk).Has(ViewChannel) || !s.KnowsChannel(w.talk); unseen != errors.Is(err, ErrChannelHidden) {
			t.Errorf("%s: does not see the channel: %v, answer: %v", name, unseen, err)
		}
	}
}

func TestANewGuestLinkIsHiddenLikeItsChannel(t *testing.T) {
	w := newGuestWorld(time.Now())
	sub := Subject{ID: w.creator}
	want := GuestLink{Kind: GuestPost, Channel: w.forum, Post: w.post, Creator: w.creator}
	if got := w.snap().NewGuestLink(sub, w.forum, w.post); got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
	w.hide(w.forum)
	want.Hidden = true
	if got := w.snap().NewGuestLink(sub, w.forum, w.post); got != want {
		t.Fatalf("in a hidden forum: got %+v, want %+v", got, want)
	}
}

func TestTheWaitOfAGuestIsThatOfANewMember(t *testing.T) {
	w := newGuestWorld(time.Now())
	w.st.NewMember = NewMemberRules{Write: 5 * time.Minute, Speak: time.Hour}
	s := w.snap()
	if s.GuestWait(GuestTalk) != time.Hour || s.GuestWait(GuestChat) != 5*time.Minute || s.GuestWait(GuestPost) != 5*time.Minute {
		t.Fatalf("waits: %v %v %v", s.GuestWait(GuestTalk), s.GuestWait(GuestChat), s.GuestWait(GuestPost))
	}
	w.st.Everyone |= BypassNewMemberLimits
	if d := w.snap().GuestWait(GuestTalk); d != 0 {
		t.Fatalf("nobody waits here, a guest %v", d)
	}
}

// Manage invites outlasts new rules, so a missing permission is not the reason.
func TestAManagerWithNewRulesIsToldToAcceptThem(t *testing.T) {
	w := newGuestWorld(time.Now())
	w.st.Everyone |= CreateInvites
	w.st.RulesVersion = 2
	s, sub := w.snap(), Subject{ID: w.creator}
	if err := s.ShareRefusal(sub, s.NewGuestLink(sub, w.chat, uuid.Nil)); !errors.Is(err, ErrRulesNotAccepted) {
		t.Fatalf("got %v", err)
	}
}
