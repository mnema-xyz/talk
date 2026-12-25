package groupline

import (
	"slices"
	"time"

	"github.com/google/uuid"
)

// Guests came over a link, without an account. One person can bring many, so
// their seats count for less than those of members (doc/talk-lead.md, "Guests").
// Without guests nothing here changes anything.

func (s *seat) isGuest() bool { return s.link != uuid.Nil }

func isMember(s *seat) bool { return !s.isGuest() }
func anybody(*seat) bool    { return true }

// turnAfter is how long work has waited before s may do it without the lead.
// Guests come after the members.
func (s *seat) turnAfter() time.Duration {
	if s.isGuest() {
		return 2 * TurnAfter
	}
	return TurnAfter
}

// packageWaits is how long a package waits before it counts as one nobody can
// use: long enough that everybody on the line has had a turn.
func (l *Line) packageWaits() time.Duration {
	if slices.ContainsFunc(l.seats, func(s *seat) bool { return s.isGuest() && s.onLine() }) {
		return VainAfter + TurnAfter
	}
	return VainAfter
}

// hasBetterLead reports whether a guest leads although a member could that has
// shown that it holds the state, or could found a group.
func (l *Line) hasBetterLead(can func(*seat) bool) bool {
	return l.lead.isGuest() && slices.ContainsFunc(l.seats, func(s *seat) bool {
		return isMember(s) && can(s) && (s.standing == proven || !l.live)
	})
}

// isStoodInFor reports whether s, a guest, does the work of a member who leads.
// That does not cost the member the lead.
func (l *Line) isStoodInFor(s *seat) bool {
	return s.isGuest() && l.lead != nil && isMember(l.lead)
}

// isKeptForMembers reports whether a guest that waits is no reason to give the
// group up, because a member who gives signs holds it.
func (l *Line) isKeptForMembers(now time.Time, waiting *seat) bool {
	return waiting.isGuest() && slices.ContainsFunc(l.seats, func(s *seat) bool {
		return isMember(s) && s.onLine() && s.there(now)
	})
}

// noteMoved notes that s, who is not the maker of the group's state, holds it.
// Among the members alone that says something only if it is not the same one
// over and over: a member who follows the commits of guests and lets nobody in.
func (l *Line) noteMoved(now time.Time, s *seat) {
	l.moved = now
	if isMember(s) && (!l.madeByGuest || slices.ContainsFunc(l.seats, func(o *seat) bool { return o != s && isMember(o) && o.standing == proven })) {
		l.movedMember = now
	}
}

// payToAsk takes a try to be let in, or returns how long it takes until there is
// one. The first try of a guest is its own, all others are those of its link.
func (l *Line) payToAsk(now time.Time, s *seat) time.Duration {
	if !s.isGuest() {
		return l.asking.pay(now, s.user)
	}
	if !l.came[s.user] {
		l.came[s.user] = true
		return 0
	}
	return l.asking.pay(now, s.link)
}
