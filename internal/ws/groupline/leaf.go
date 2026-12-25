package groupline

import (
	"time"

	"github.com/google/uuid"
)

// The keys of the members in the group, and their renewal.

// leaf is what the line knows of a member the taken commits left in the group.
// It lasts until the member is let in anew or taken out, also without a seat:
// leaving and coming back changes nothing.
type leaf struct {
	key   time.Time     // when it came in, or its key was last renewed
	idle  time.Time     // since when its member is not on the line, with or without a seat
	apart time.Time     // since when its member has no connection
	away  time.Duration // for how long it had none before that
	// proposal asks for the renewal of the key in the current state: the first one
	// the member made there. A commit on its way may use it, whatever has become of
	// the member since, so no other can take its place.
	proposal []byte
	asked    time.Time // when it first asked, until its key is renewed
}

// hasOldKey reports whether the group has a key of a member that is not on the
// line. Only the server knows: such a member need not wait with a package.
func (l *Line) hasOldKey(s *seat) bool { return !s.onLine() && l.names[s.user] != nil }

func (l *Line) renewedLately(now time.Time, user uuid.UUID) bool {
	at, known := l.renewed[user]
	return known && now.Sub(at) < RenewEvery
}

// propose passes on the first proposal of a member in a state, and ignores any
// other: with a second one, not everybody could follow a commit that used the first.
func (l *Line) propose(now time.Time, s *seat, m Propose) []Out {
	f := l.names[s.user]
	if !l.live || m.Number != l.number || !s.onLine() || f == nil || f.proposal != nil || l.renewedLately(now, s.user) {
		return nil
	}
	if f.asked.IsZero() {
		f.asked = now
	}
	f.proposal = m.Proposal
	return l.finish([]Out{{To: l.conns(s), Message: l.proposalOf(s.user)}})
}

func (l *Line) proposalOf(user uuid.UUID) Proposal {
	return Proposal{User: user, Number: l.number, Proposal: l.names[user].proposal}
}

// proposalsWithoutSeat tells a page the proposals that its room does not show,
// because their members have left.
func (l *Line) proposalsWithoutSeat(conn Conn) (out []Out) {
	for u, f := range l.names {
		if f.proposal != nil && l.seatOf(u) == nil {
			out = append(out, Out{To: []Conn{conn}, Message: l.proposalOf(u)})
		}
	}
	return out
}

// renewsItsMaker reports whether a commit brings a new key of the one who made
// it. That is so in MLS unless it does nothing but let members in.
func (m Commit) renewsItsMaker() bool {
	return len(m.Adds) == 0 || len(m.Removes)+len(m.Renews) > 0
}

// keep brings the names of who is in the group, and the age of their keys, to the
// next state.
func (l *Line) keep(now time.Time, by uuid.UUID, m Commit) {
	if m.Base == nil {
		clear(l.names)
		l.names[by] = &leaf{key: now}
	}
	for _, u := range m.Removes {
		delete(l.names, u)
	}
	for _, a := range m.Adds {
		l.names[a.User] = &leaf{key: now}
	}
	if m.renewsItsMaker() {
		l.hasNewKey(now, by)
	}
	for _, u := range m.Renews {
		if f := l.names[u]; f != nil && f.proposal != nil {
			l.hasNewKey(now, u)
			l.renewed[u] = now
		}
	}
	for _, f := range l.names { // they were made for the state before
		f.proposal = nil
	}
}

func (l *Line) hasNewKey(now time.Time, user uuid.UUID) {
	if f := l.names[user]; f != nil {
		f.key, f.asked = now, time.Time{}
	}
}
