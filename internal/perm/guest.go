package perm

import (
	"sync/atomic"
	"time"

	"github.com/google/uuid"
)

// Guests come in through a short link, without an account, and see one place.
// They are rows of users, but not members: no @everyone, no role and no
// overwrite reaches them. All they hold comes from the link they came through,
// and the link counts only as long as the member who made it could make it
// again right now (MayShare). Channel, Global and everything built on them
// answer nothing for a guest, except for the Talk of a Talk link; the guest
// routes ask Guest.

// GuestKind is what a guest link leads to.
type GuestKind string

const (
	GuestTalk GuestKind = "talk" // a Talk and its chat
	GuestChat GuestKind = "chat" // a text channel
	GuestPost GuestKind = "post" // one forum post with its answers
)

// GuestsOpen says which kinds of links work, and whether hidden channels may
// be shared. What is false does not exist: links of that kind cannot be made
// and their guests hold nothing.
type GuestsOpen struct{ Talk, Chat, Post, Hidden bool }

func (o GuestsOpen) kind(k GuestKind) bool {
	switch k {
	case GuestTalk:
		return o.Talk
	case GuestChat:
		return o.Chat
	case GuestPost:
		return o.Post
	}
	return false
}

// guestsOpen is the switch of the feature: every kind of link is open, hidden
// channels are not shared. The community's own switch is guest_links_enabled.
func guestsOpen() GuestsOpen {
	if o := guestsOpenInTests.Load(); o != nil {
		return *o
	}
	return GuestsOpen{Talk: true, Chat: true, Post: true}
}

// guestsOpenInTests is nil except in integration tests (OpenGuestsForTests).
// Atomic: a server of the test before may still load a snapshot.
var guestsOpenInTests atomic.Pointer[GuestsOpen]

const (
	// guestRights is the most a guest of a chat or a post holds, guestTalkRights
	// the most in a Talk: no files, no camera, no screen, nobody to notify.
	guestRights     = ViewChannel | SendMessages | AddReactions
	guestTalkRights = guestRights | Connect | Speak
)

// guestIDMark is the last group of every guest's id (users_guest_is_plain,
// migration 0116). It stands at the end because the erasure names a deleted
// account after the first bytes of its id.
var guestIDMark = [6]byte{0xff, 0xff, 0xff, 0xff, 0xff, 0xff}

// NewGuestID returns the id for a new guest.
func NewGuestID() uuid.UUID {
	id := uuid.New()
	copy(id[10:], guestIDMark[:])
	return id
}

// WasGuest reports whether id belongs to a guest or to a member who once was
// one: a guest who becomes a member keeps the id.
func WasGuest(id uuid.UUID) bool { return [6]byte(id[10:]) == guestIDMark }

// GuestLink is a link as far as permissions go.
type GuestLink struct {
	ID      uuid.UUID
	Kind    GuestKind
	Channel uuid.UUID
	Post    uuid.UUID // GuestPost only
	// Hidden: made for a channel @everyone does not see, by somebody who
	// manages channels. Without it a channel that becomes hidden loses its guests.
	Hidden  bool
	Creator uuid.UUID
}

// GuestVisit is one guest: the link and since when they are there.
type GuestVisit struct {
	Link  GuestLink
	Since time.Time
}

// SeenMessage is what decides whether a guest sees a message.
type SeenMessage struct {
	ID, Channel uuid.UUID
	Parent      uuid.UUID // the post or message it answers in a thread; uuid.Nil: none
	CreatedAt   time.Time
}

// Sees reports whether the guest may see m: in a Talk or a chat what was
// written after they came in, without the threads; of a post everything.
func (v GuestVisit) Sees(m SeenMessage) bool {
	if m.Channel != v.Link.Channel {
		return false
	}
	switch v.Link.Kind {
	case GuestTalk, GuestChat:
		return m.Parent == uuid.Nil && m.CreatedAt.After(v.Since)
	case GuestPost:
		return v.Link.Post != uuid.Nil && (m.ID == v.Link.Post || m.Parent == v.Link.Post)
	}
	return false
}

// Guest returns the visit of a guest and what they may do at its place. It is
// false for everybody else and for a guest who may be nowhere: the visit or
// the link ended, or the link's creator could not make it any more.
func (s *Snapshot) Guest(id uuid.UUID) (GuestVisit, Set, bool) {
	v, ok := s.guests[id]
	if !ok || !s.MayShare(Subject{ID: v.Link.Creator}, v.Link) {
		return GuestVisit{}, 0, false
	}
	most := guestRights
	if v.Link.Kind == GuestTalk {
		most = guestTalkRights
	}
	// The link shows the place; the rest is what @everyone holds there.
	p := (s.everyoneIn(v.Link.Channel) | ViewChannel) & most
	return v, s.hold(id, s.silence(id, p)), true
}

// MayShare reports whether sub may let guests in through link right now. It
// is asked when a link is made, when somebody comes in or is let in, and by
// Guest every time, so a creator who loses the right needs no event. Somebody
// disabled, banned, erased, in timeout or with new rules to accept has no such
// right while that lasts, whatever they hold otherwise.
func (s *Snapshot) MayShare(sub Subject, link GuestLink) bool {
	ch := link.Channel
	if s.guestLinksOff || s.isGuest(sub) || s.bots[sub.ID] || s.barred(sub.ID) {
		return false
	}
	if !s.guestsOpen.kind(link.Kind) || s.linkKinds[ch] != link.Kind || s.stages[ch] || s.IsPrivate(ch) {
		return false
	}
	if !s.EveryoneCanView(ch) && (!link.Hidden || !s.guestsOpen.Hidden) {
		return false
	}
	p := s.Channel(sub, ch)
	need, invite := s.shareNeeds(link)
	return p.Has(need) && p.HasAny(invite)
}

// shareNeeds is what sharing link takes: all of need and one of invite.
func (s *Snapshot) shareNeeds(link GuestLink) (need, invite Set) {
	need, invite = ViewChannel, CreateInvites
	if link.Kind == GuestTalk {
		need |= Connect
	}
	if !s.EveryoneCanView(link.Channel) {
		need |= ManageChannels
	}
	if !s.guestLinksManagersOnly {
		invite |= CreateMemberInvites
	}
	return need, invite
}

// barred reports whether the member may not act for now. Unlike silence it
// takes Manage invites too, which a timeout leaves alone.
func (s *Snapshot) barred(id uuid.UUID) bool {
	_, timeout := s.Timeout(id)
	return s.inactive[id] || timeout || s.RulesPending(id)
}

// isGuest reports whether sub is a guest, or an id with the mark of one that
// the snapshot has not seen as a member yet: it fails closed.
func (s *Snapshot) isGuest(sub Subject) bool {
	return WasGuest(sub.ID) && !s.formerGuests[sub.ID] && !s.IsOwner(sub)
}

// IsGuest reports whether id is a guest's, during the visit and after it; a
// guest who became a member is none. It is for showing who somebody is.
func (s *Snapshot) IsGuest(id uuid.UUID) bool { return s.isGuest(Subject{ID: id}) }

// guestIn is Channel for a guest: their Talk, nothing else. A chat and a forum
// answer nothing, because whoever may view a channel is sent all its events;
// the guest routes and Sees show their guests what is theirs.
func (s *Snapshot) guestIn(id, ch uuid.UUID) Set {
	v, p, ok := s.Guest(id)
	if !ok || v.Link.Kind != GuestTalk || v.Link.Channel != ch {
		return 0
	}
	return p
}
