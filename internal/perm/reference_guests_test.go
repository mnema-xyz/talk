package perm_test

import (
	"fmt"
	"math/rand/v2"
	"slices"
	"time"

	"github.com/google/uuid"
	. "github.com/mnema-xyz/talk/v4/internal/perm"
)

// The guest half of the reference model (reference_model_test.go): the rules
// of guest.go written down once more, plainly, for the generated communities.

// everyoneBits is what @everyone alone holds in a channel of the community.
func (m refModel) everyoneBits(ch uuid.UUID) Set {
	p := m.st.Everyone
	if p&Administrator != 0 {
		return All
	}
	for _, sc := range []Scope{m.st.CategoryOv[m.st.ChannelCat[ch]], m.st.ChannelOv[ch]} {
		if o, ok := sc.Roles[m.st.EveryoneID]; ok {
			p = p&^o.Deny | o.Allow
		}
	}
	return p
}

// mayShare: the community lets guests in, the kind is open and fits the
// channel, and the creator sees it, may invite there, may join a Talk they
// share and manages a channel that @everyone does not see. Nobody shares
// anything while disabled, banned, in timeout or before accepting new rules.
func (m refModel) mayShare(u uuid.UUID, l GuestLink) bool {
	_, call := m.st.DMTalks[l.Channel]
	kind, known := m.st.LinkKinds[l.Channel]
	open := map[GuestKind]bool{GuestTalk: m.st.GuestsOpen.Talk, GuestChat: m.st.GuestsOpen.Chat, GuestPost: m.st.GuestsOpen.Post}[l.Kind]
	if m.st.GuestLinksOff || !open || !known || kind != l.Kind || call || m.st.Stages[l.Channel] || m.bot(u) {
		return false
	}
	if m.st.Inactive[u] || m.timedOut(u) || m.rulesPending(u) {
		return false
	}
	p := m.channel(u, l.Channel)
	invites := p&CreateInvites != 0 || (!m.st.GuestLinksManagersOnly && p&CreateMemberInvites != 0)
	if p&ViewChannel == 0 || !invites || (l.Kind == GuestTalk && p&Connect == 0) {
		return false
	}
	if m.everyoneBits(l.Channel)&ViewChannel == 0 {
		return l.Hidden && m.st.GuestsOpen.Hidden && p&ManageChannels != 0
	}
	return true
}

// guest is what a guest holds at the place of their link.
func (m refModel) guest(u uuid.UUID) (Set, bool) {
	v, ok := m.st.Guests[u]
	if !ok || !m.mayShare(v.Link.Creator, v.Link) {
		return 0, false
	}
	p := ViewChannel | m.everyoneBits(v.Link.Channel)&(SendMessages|AddReactions)
	if v.Link.Kind == GuestTalk {
		p |= m.everyoneBits(v.Link.Channel) & (Connect | Speak)
	}
	if m.timedOut(u) {
		p &^= refTimeout
	}
	return m.hold(u, p), true
}

// formerGuest picks a new member's id: now and then one who once was a guest.
func (g *community) formerGuest(r *rand.Rand) uuid.UUID {
	if r.IntN(6) > 0 {
		return uuid.New()
	}
	id := NewGuestID()
	g.st.FormerGuests[id] = true
	return id
}

// genGuests adds up to four guests, with everything a member could have (a
// role, an overwrite, a seat in a conversation) that must not count for them.
func (g *community) genGuests(r *rand.Rand, now time.Time) {
	g.st.GuestsOpen = GuestsOpen{Talk: r.IntN(5) > 0, Chat: r.IntN(5) > 0, Post: r.IntN(5) > 0, Hidden: r.IntN(5) > 0}
	g.st.GuestLinksOff, g.st.GuestLinksManagersOnly = r.IntN(12) == 0, r.IntN(4) == 0
	for _, u := range g.users {
		g.st.Inactive[u] = !g.st.Owners[u] && r.IntN(8) == 0
	}
	kinds := []GuestKind{GuestTalk, GuestChat, GuestPost}
	for _, ch := range g.chans {
		if k := kinds[r.IntN(3)]; r.IntN(10) > 0 {
			g.st.LinkKinds[ch] = k
		}
		if r.IntN(10) == 0 {
			g.st.Stages[ch] = true
		}
	}
	for range r.IntN(5) {
		id, ch := NewGuestID(), g.chans[r.IntN(len(g.chans))]
		kind := g.st.LinkKinds[ch]
		if r.IntN(8) == 0 {
			kind = kinds[r.IntN(3)]
		}
		link := GuestLink{ID: uuid.New(), Kind: kind, Channel: ch, Hidden: r.IntN(3) > 0, Creator: g.users[r.IntN(len(g.users))]}
		g.st.Guests[id] = GuestVisit{Link: link, Since: now.Add(-time.Hour)}
		g.guests = append(g.guests, id)
		g.st.Joined[id] = now.Add(-time.Duration(r.IntN(3600)) * time.Second)
		if r.IntN(5) == 0 {
			g.st.Timeouts[id] = Timeout{Until: now.Add(time.Minute)}
		}
		if len(g.roles) > 0 && r.IntN(3) == 0 {
			g.st.UserRoles[id] = []uuid.UUID{g.roles[0]}
		}
		if sc, ok := g.st.ChannelOv[ch]; ok && r.IntN(2) == 0 {
			sc.Members[id] = AllowDeny{Allow: ChannelScoped}
		}
		for _, members := range g.st.DMs {
			members[id] = r.IntN(2) == 0
		}
	}
	g.guests = append(g.guests, NewGuestID()) // one the snapshot does not know
}

// compareGuests asks everything about every guest, and about every member
// whether they may share every channel.
func compareGuests(m refModel, snap *Snapshot, g community, diffs *[]string) int {
	asked := 0
	note := func(format string, args ...any) { *diffs = append(*diffs, fmt.Sprintf(format, args...)) }
	for _, u := range g.guests {
		sub, want := Subject{ID: u}, map[uuid.UUID]Set{}
		rights, there := m.guest(u)
		v, got, ok := snap.Guest(u)
		if ok != there || got != rights || (ok && v != m.st.Guests[u]) {
			note("Guest(%s) = %v %b %v, reference %b %v", u, v, got, ok, rights, there)
		}
		if there && m.st.Guests[u].Link.Kind == GuestTalk {
			want[m.st.Guests[u].Link.Channel] = rights
		}
		for _, ch := range append(slices.Clone(g.chans), g.dmIDs...) {
			if got := snap.Channel(sub, ch); got != want[ch] {
				note("Channel(guest %s, %s) = %b, reference %b", u, ch, got, want[ch])
			}
			asked++
		}
		for _, cat := range g.cats {
			if snap.CategoryPerms(sub, cat) != 0 || snap.CategoryVisible(sub, cat) {
				note("a guest %s holds something in category %s", u, cat)
			}
		}
		if p := snap.Global(sub); p != 0 || snap.CanStartDM(sub) || len(snap.ChannelPermissions(sub)) != len(want) || snap.ViewableChannels(sub) == nil {
			note("guest %s: Global %b, conversations %v, channels %v", u, p, snap.CanStartDM(sub), snap.ChannelPermissions(sub))
		}
		asked += 4
	}
	for _, u := range append(slices.Clone(g.users), g.guests...) {
		for _, ch := range g.chans {
			l := GuestLink{Kind: m.st.LinkKinds[ch], Channel: ch, Hidden: asked%2 == 0}
			want := !slices.Contains(g.guests, u) && m.mayShare(u, l)
			if got := snap.MayShare(Subject{ID: u}, l); got != want {
				note("MayShare(%s, %+v) = %v, reference %v", u, l, got, want)
			}
			asked++
		}
	}
	return asked
}

// guestFeatures names the guests a community has, for the generator's own check.
func guestFeatures(m refModel, g community, out map[string]bool) {
	for _, u := range g.guests {
		v, known := m.st.Guests[u]
		_, there := m.guest(u)
		hidden := known && m.everyoneBits(v.Link.Channel)&ViewChannel == 0
		out["guest who is there"] = out["guest who is there"] || there
		out["guest in a hidden channel"] = out["guest in a hidden channel"] || (there && hidden)
		out["guest of a channel that became hidden"] = out["guest of a channel that became hidden"] || (hidden && !v.Link.Hidden)
	}
	for _, v := range m.st.Guests {
		out["guest of an inactive creator"] = out["guest of an inactive creator"] || m.st.Inactive[v.Link.Creator]
	}
	for _, u := range g.users {
		out["former guest"] = out["former guest"] || m.st.FormerGuests[u]
	}
}
