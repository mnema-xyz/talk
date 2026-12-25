package groupline

import (
	"slices"
	"time"

	"github.com/google/uuid"
)

// Limits of one commit. The largest one allowed fits, in base64 and with all
// its names, into the 128 KiB a socket takes from a page.
const (
	MaxCommit  = 24 << 10
	MaxWelcome = 64 << 10
	// MaxAdds is how many members one commit lets in.
	MaxAdds = 20
	// MaxNames is how many members one commit removes and renews together.
	MaxNames = 150
)

// commit takes a commit or refuses it by name. A refused one changes nothing;
// its sender alone is told why.
func (l *Line) commit(now time.Time, s *seat, m Commit) []Out {
	if why := l.refuse(now, s, m); why != "" {
		return []Out{{To: []Conn{s.conn}, Message: Refused{Next: m.Next, Reason: why, Place: l.place()}}}
	}
	if m.Base != nil && l.oldest(now, m) < 0 { // asked before the seats move on
		l.renewed[s.user] = now
	}
	base := uint64(0)
	if m.Base != nil {
		base = l.number
	}
	for _, o := range l.seats {
		if o.standing == proven && o.user != l.maker {
			l.noteMoved(now, o) // the group was of use to others, who now need a moment to prove the next state
		}
	}
	l.number++
	l.live, l.proof = true, m.Next
	if s != l.lead && !l.isStoodInFor(s) { // who did the work leads from now on
		if l.lead != nil {
			l.toEnd(l.lead)
		}
		l.lead = s
	}
	added := l.advance(now, s, m)
	l.choose(now)
	return l.finish(l.tellTaken(s, m, base, added))
}

// refuse returns why a commit is not taken, or "". The order matters only for
// the reason given.
func (l *Line) refuse(now time.Time, s *seat, m Commit) Reason {
	switch {
	case len(m.Commit) > MaxCommit || len(m.Welcome) > MaxWelcome:
		return TooLarge
	case !wellFormed(s.user, m):
		return Malformed
	case m.Base == nil && l.live, m.Base != nil && !l.mayGoOn(now, s.user, *m.Base):
		return NotCurrent
	case !l.packagesWait(m.Adds):
		return PackageGone
	case slices.ContainsFunc(m.Removes, func(u uuid.UUID) bool { return !lets(m.Adds, u) && l.mustStay(now, u) }):
		return StillHere
	case s != l.lead && (l.oldest(now, m) < s.turnAfter() || l.isTooEarly(now, s, m)):
		return NotLead
	case s == l.lead && m.Base != nil && l.oldest(now, m) < 0 && l.renewedLately(now, s.user):
		return NothingToDo
	}
	return ""
}

// isTooEarly reports whether a commit uses a package with which the lead still
// has the first try, whatever other work it does. A founder lets in whom it likes.
func (l *Line) isTooEarly(now time.Time, by *seat, m Commit) bool {
	return m.Base != nil && slices.ContainsFunc(m.Adds, func(a Add) bool { return now.Sub(l.seatOf(a.User).offered) < by.turnAfter() })
}

// wellFormed reports whether a commit agrees with itself. It says nothing about
// names the line does not expect: the members compare the names with the
// content, which the server does not look into.
func wellFormed(by uuid.UUID, m Commit) bool {
	if m.Next == (Proof{}) || len(m.Adds) > MaxAdds || len(m.Removes)+len(m.Renews) > MaxNames {
		return false
	}
	if (len(m.Welcome) > 0) != (len(m.Adds) > 0) {
		return false
	}
	// Whoever founds a group has nobody to renew or to remove, and nobody else follows its commit.
	if m.Base == nil && len(m.Commit)+len(m.Removes)+len(m.Renews) > 0 {
		return false
	}
	if m.Base != nil && len(m.Commit) == 0 {
		return false
	}
	leaves := map[uuid.UUID]bool{by: true} // every member but the sender has at most one part in it, or is let in anew
	for _, u := range slices.Concat(m.Removes, m.Renews) {
		if leaves[u] {
			return false
		}
		leaves[u] = true
	}
	adds := map[uuid.UUID]bool{by: true}
	for _, a := range m.Adds {
		if adds[a.User] || slices.Contains(m.Renews, a.User) {
			return false
		}
		adds[a.User] = true
	}
	return true
}

func lets(adds []Add, user uuid.UUID) bool {
	return slices.ContainsFunc(adds, func(a Add) bool { return a.User == user })
}

// packagesWait reports whether each member still waits with the very package
// the commit used. So nobody meets a package it was not given.
func (l *Line) packagesWait(adds []Add) bool {
	for _, a := range adds {
		if s := l.seatOf(a.User); s == nil || s.pkg == nil || PackageIDOf(s.pkg) != a.Package {
			return false
		}
	}
	return true
}

// mustStay reports whether nobody may take a member out: it is in the Talk, on
// the line, was heard lately, and its key is not too old.
func (l *Line) mustStay(now time.Time, user uuid.UUID) bool {
	s, f := l.seatOf(user), l.names[user]
	return s != nil && s.onLine() && now.Sub(s.beat) < SilentFor && (f == nil || now.Sub(f.key) < KeyFor)
}

// advance moves every seat to the new state and returns who was let in.
func (l *Line) advance(now time.Time, by *seat, m Commit) (added []*seat) {
	l.keep(now, by.user, m)
	l.maker, l.madeByGuest = by.user, by.isGuest()
	for _, s := range l.seats {
		switch {
		case s == by:
			s.standing, s.pkg, s.waits = proven, nil, time.Time{}
		case lets(m.Adds, s.user):
			s.standing, s.pkg = named, nil // it waits until it proves the state
			s.beat = now                   // and could not send a heartbeat before
			added = append(added, s)
		case slices.Contains(m.Removes, s.user):
			s.leaveLine()
		case s.onLine():
			s.standing = named
		}
	}
	return added
}

func (l *Line) tellTaken(by *seat, m Commit, base uint64, added []*seat) []Out {
	mine := Taken{By: by.user, Base: base, Name: l.current().Name(), Adds: m.Adds, Removes: m.Removes, Renews: m.Renews, Place: l.place()}
	out := []Out{{To: []Conn{by.conn}, Message: mine}}
	var in, rest []Conn
	for _, s := range l.seats {
		switch {
		case s == by || s.conn == 0:
		case slices.Contains(added, s):
			in = append(in, s.conn)
		default:
			rest = append(rest, s.conn)
		}
	}
	welcome, follow := mine, mine
	welcome.Welcome, follow.Commit = m.Welcome, m.Commit
	return append(out, Out{To: in, Message: welcome}, Out{To: rest, Message: follow})
}
