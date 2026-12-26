package perm

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
)

// What making a guest link asks besides MayShare (guest.go).

// AnyGuestsOpen reports whether any kind of guest link works. While none
// does, the routes about guests answer like routes that do not exist.
func AnyGuestsOpen() bool { return guestsOpen.Talk || guestsOpen.Chat || guestsOpen.Post }

// NewGuestLink is the link sub would make to ch: its kind follows from the
// channel, and it is marked hidden when @everyone does not see the channel.
func (s *Snapshot) NewGuestLink(sub Subject, ch, post uuid.UUID) GuestLink {
	return GuestLink{Kind: s.linkKinds[ch], Channel: ch, Post: post, Creator: sub.ID, Hidden: !s.EveryoneCanView(ch)}
}

// ShareRefusal says why sub may not share link right now; nil exactly when
// MayShare allows it. A channel sub does not see answers as one that does not
// exist, before anything else is said about it.
func (s *Snapshot) ShareRefusal(sub Subject, link GuestLink) error {
	if s.MayShare(sub, link) {
		return nil
	}
	p := s.Channel(sub, link.Channel)
	switch {
	case !p.Has(ViewChannel), !s.KnowsChannel(link.Channel) && !s.IsPrivate(link.Channel):
		return ErrChannelHidden // the Owner holds everything, also in a channel that is gone
	case link.Kind == "" || s.stages[link.Channel] || s.IsPrivate(link.Channel):
		return httpx.ErrInvalidInput("this channel cannot be shared with guests")
	case !s.guestsOpen.kind(link.Kind) || (link.Hidden && !s.guestsOpen.Hidden):
		return httpx.ErrNotFound("guest links to this channel do not exist")
	case s.guestLinksOff:
		return httpx.ErrForbidden("guest links are switched off")
	case s.RulesPending(sub.ID):
		return ErrRulesNotAccepted
	}
	need, invite := s.shareNeeds(link)
	if err := s.Deny(sub, p, need); err != nil {
		return err
	}
	if !p.HasAny(invite) {
		// Create invites is the smaller of the two; name it where it is enough.
		if invite.Has(CreateMemberInvites) {
			invite = CreateMemberInvites
		}
		return s.Deny(sub, p, invite)
	}
	return httpx.ErrForbidden("you cannot share this channel with guests")
}

// GuestWait is how long a guest who comes in now waits, like every new member,
// until they may speak (in a Talk) or write (elsewhere); 0: not at all.
func (s *Snapshot) GuestWait(kind GuestKind) time.Duration {
	if s.everyone.HasAny(Administrator | BypassNewMemberLimits) {
		return 0
	}
	if kind == GuestTalk {
		return s.newMember.Speak
	}
	return s.newMember.Write
}

// SnapshotTx reads the permission state inside the caller's transaction, for a
// change that asks its permission again under its own locks. It is never kept
// for others. A permission change that commits after it was read is not in it:
// what the transaction stores must be judged again when it is used.
func (s *Service) SnapshotTx(ctx context.Context, q db.Querier) (*Snapshot, error) {
	if s == nil {
		return nil, errNoService
	}
	snap := newSnapshot(s.now())
	if err := snap.read(ctx, q); err != nil {
		return nil, fmt.Errorf("load permissions: %w", err)
	}
	return snap, nil
}
