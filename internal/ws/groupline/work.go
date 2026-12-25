package groupline

import (
	"slices"
	"time"

	"github.com/google/uuid"
)

const (
	// TurnAfter is how long a piece of work waits for the lead alone. Then
	// anybody on the line may do it (rule 4).
	TurnAfter = 5 * time.Second
	// VainAfter is how long somebody waits in vain (rule 6).
	VainAfter = 10 * time.Second
)

// watch keeps the clocks of the work nobody asks for: a group is missing, or
// somebody left it. The clocks of the others are in their seats. A clock runs
// on whatever is committed meanwhile, until its own work is done.
func (l *Line) watch(now time.Time) {
	if l.live || l.lead == nil {
		l.missing = time.Time{}
	} else if l.missing.IsZero() {
		l.missing = now
	}
	for _, s := range l.seats {
		note(&s.deaf, now, s.standing != proven)
	}
	for u, f := range l.names {
		s := l.seatOf(u)
		isApart := s == nil || s.conn == 0
		if !isApart {
			f.away += since(now, f.apart)
		}
		note(&f.apart, now, isApart)
		note(&f.idle, now, s == nil || !s.onLine()) // one clock: by coming and going nobody starts it anew
	}
}

// note keeps the moment since when something is so.
func note(at *time.Time, now time.Time, so bool) {
	if !so {
		*at = time.Time{}
	} else if at.IsZero() {
		*at = now
	}
}

// since is the time since a moment, and none if there is no such moment.
func since(now, at time.Time) time.Duration {
	if at.IsZero() {
		return 0
	}
	return now.Sub(at)
}

func waited(now, since time.Time, long time.Duration) bool {
	return !since.IsZero() && now.Sub(since) >= long
}

// oldest returns for how long the oldest work in a commit has waited: a group to
// be founded, a package, a key to be renewed as proposed, a member who left, has
// fallen silent, never renews its key, or is off the line and not let in anew. It
// is negative if the commit does no work.
//
// A package counts from when it came, not from when its member began to wait: the
// lead has the first try with each. Else whoever spoiled one try of a member that
// has waited long could be first with every package after it.
func (l *Line) oldest(now time.Time, m Commit) time.Duration {
	longest := time.Duration(-1)
	count := func(at time.Time) {
		if !at.IsZero() {
			longest = max(longest, now.Sub(at), 0)
		}
	}
	if m.Base == nil { // whom the founder lets in at the same time does not count
		count(l.missing)
		return longest
	}
	for _, a := range m.Adds {
		count(l.seatOf(a.User).offered)
	}
	for _, u := range m.Removes {
		if !lets(m.Adds, u) { // else it comes in anew, and its package counts
			count(l.overdue(u))
		}
	}
	for _, u := range m.Renews {
		if f := l.names[u]; f != nil && f.proposal != nil {
			count(f.asked)
		}
	}
	return longest
}

// overdue returns since when a member has to be taken out of the group, zero for
// one that is not in it. For a member on the line the moment can lie ahead.
func (l *Line) overdue(user uuid.UUID) time.Time {
	s, f := l.seatOf(user), l.names[user]
	if s != nil && s.onLine() {
		silent := s.beat.Add(SilentLimit)
		if f != nil && f.key.Add(KeyFor).Before(silent) {
			return f.key.Add(KeyFor)
		}
		return silent
	}
	if f == nil {
		return time.Time{}
	}
	return f.idle
}

// endVain looks after those who wait in vain. The group is given up only when
// it cannot let anybody in; else it is the package that nobody can use.
func (l *Line) endVain(now time.Time) (out []Out) {
	for _, s := range slices.Clone(l.seats) {
		if s.conn == 0 || s.waits.IsZero() || !l.live {
			continue
		}
		if l.isOutOfReach(now, s, anybody, l.moved) && !l.isKeptForMembers(now, s) {
			l.giveUp(now, nil)
			return out
		}
		if !s.isGuest() && s.there(now) && l.isOutOfReach(now, s, isMember, l.movedMember) && l.asking.owe(now, s.user) {
			l.giveUp(now, s)
			return out
		}
		// Others who are let in give a package more time, but not without end: its page asks again only when it is told to.
		if s.pkg == nil || (!l.isInVain(now, s.offered, l.packageWaits(), l.moved) && !waited(now, s.offered, 2*VainAfter)) {
			continue
		}
		s.pkg, s.waits = nil, time.Time{}
		out = append(out, l.tellSeat(s, SeatHere, nil), Out{To: []Conn{s.conn}, Message: Later{}})
	}
	return out
}

// isInVain reports whether something waits for that long, and since moved nobody was let in either.
func (l *Line) isInVain(now, since time.Time, long time.Duration, moved time.Time) bool {
	return waited(now, since, long) && now.Sub(moved) >= long
}

// isOutOfReach reports whether nobody can let s into the group: no connected
// member holds it, for a while none that gives a sign, or for longer nobody
// but one, its maker as a rule, has shown that it can use it. Once s has waited
// for a while, only those count whom counts names; moved is when one of them
// was let in last.
func (l *Line) isOutOfReach(now time.Time, s *seat, counts func(*seat) bool, moved time.Time) bool {
	long := waited(now, s.waits, TurnAfter)
	if !slices.ContainsFunc(l.seats, func(o *seat) bool { return o.onLine() && o.conn != 0 && (!long || counts(o) && o.there(now)) }) {
		return true
	}
	proved := 0
	for _, o := range l.seats {
		if counts(o) && o.standing == proven && o.there(now) {
			proved++
		}
	}
	return proved <= 1 && l.isInVain(now, s.waits, VainAfter, moved)
}

// giveUp ends the group. The next in the queue founds a new one, so whoever
// held this one goes to the end. Nobody pays for asking again but payer, the
// member for whose sake alone it happens, if there is one.
func (l *Line) giveUp(now time.Time, payer *seat) {
	l.GivenUp++
	for _, s := range slices.Clone(l.seats) {
		if s.standing == proven {
			l.toEnd(s)
		}
		s.leaveLine()
		s.waits, s.offered = now, now
		if s != payer {
			l.asking.refund(s.user)
		}
	}
	clear(l.came)
	l.end()
	l.lead = nil
	l.choose(now)
}

func (l *Line) end() {
	l.live = false
	clear(l.names)
}

func (l *Line) toEnd(s *seat) {
	l.unseat(s)
	l.seats = append(l.seats, s)
}

// complain takes the page off the line. That costs the maker of the commit its
// place in the queue and with it the lead, and the one who complains stands
// behind it. So nobody gains the lead by complaining.
func (l *Line) complain(now time.Time, s *seat, m Complain) []Out {
	if !l.live || m.Number != l.number || !s.onLine() || s.user == l.maker {
		return nil
	}
	if maker := l.seatOf(l.maker); maker != nil && !s.isGuest() {
		l.toEnd(maker)
		if l.lead == maker {
			l.lead = nil
		}
	}
	l.leave(s)
	l.choose(now)
	if !s.isGuest() && l.isUseless() {
		l.giveUp(now, nil)
	}
	return l.finish([]Out{l.tellSeat(s, SeatHere, nil)})
}

// isUseless reports whether nobody but the maker of the last commit can use it:
// everybody else has complained, or has only a held seat and did not prove it.
func (l *Line) isUseless() bool {
	return l.live && !slices.ContainsFunc(l.seats, func(s *seat) bool {
		return s.user != l.maker && (s.standing == proven || s.onLine() && s.conn != 0)
	})
}
