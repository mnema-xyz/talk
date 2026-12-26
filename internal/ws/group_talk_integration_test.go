//go:build integration

package ws

import (
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/ws/groupline"
)

func TestMembersOfATalkShareAGroupWhileTheyComeAndGo(t *testing.T) {
	k := newGroupTalk(t, false)
	pages := k.members(3)

	pages[1].locked(func() { pages[1].write(events.ClientVoiceLeave, map[string]any{}) })
	k.together(2*time.Second, pages[0], pages[2])

	late := k.member()
	late.join(nil)
	k.together(2*time.Second, pages[0], pages[2], late)
	pages[1].join(nil)
	k.together(2*time.Second, pages[0], pages[2], late, pages[1])
}

// Whoever leads is kicked: the seat, the lead and the place in the group end at
// once, and the next member removes the kicked one.
func TestAKickedLeadIsOutAtOnceAndTheNextMemberLeads(t *testing.T) {
	k := newGroupTalk(t, false)
	pages := k.members(3)
	if !pages[0].leads() {
		t.Fatal("the first member does not lead")
	}

	k.h.KickFromChannel(pages[0].user, k.ch)

	took := k.together(2*time.Second, pages[1], pages[2])
	if !pages[1].leads() {
		t.Error("the member seated longest does not lead")
	}
	k.until(time.Second, "the kicked page was told", func() bool {
		return pages[0].is(func(p *groupPage) bool { return p.kicked == "kicked " })
	})
	// What it still sends for the group counts for nothing.
	pages[0].locked(func() { pages[0].send(groupline.KindBeat, groupline.Beat{Heartbeat: []byte("still here")}) })
	time.Sleep(100 * time.Millisecond)
	if pages[1].is(func(p *groupPage) bool { return slices.Contains(p.seen, groupline.KindBeat) }) {
		t.Error("a kicked member's message reached the Talk")
	}
	t.Logf("a new key without the kicked lead after %v", took.Round(time.Millisecond))
}

// The order of the member administration: no more acting, out of every Talk,
// and a moment later the connection ends.
func TestABannedLeadIsOutAtOnce(t *testing.T) {
	k := newGroupTalk(t, false)
	pages := k.members(3)

	k.h.EndingUser(pages[0].user)
	k.h.KickFromVoice(pages[0].user)
	k.together(2*time.Second, pages[1], pages[2])
	k.h.DisconnectUser(pages[0].user)

	k.until(2*time.Second, "the banned page is disconnected", func() bool {
		return pages[0].is(func(p *groupPage) bool { return p.conn == nil })
	})
	k.together(time.Second, pages[1], pages[2])
}

func TestASecondTabTakesTheSeatInTheGroupOver(t *testing.T) {
	k := newGroupTalk(t, true)
	pages := k.members(3)
	second := k.tabOf(pages[0].user)

	second.join(map[string]any{"takeover": true})

	k.together(2*time.Second, second, pages[1], pages[2])
	k.until(time.Second, "the first tab is told", func() bool {
		return pages[0].is(func(p *groupPage) bool { return p.kicked == "kicked voice_taken_over" })
	})
	// The first tab closes: that does not end the seat the second one has now.
	pages[0].drop()
	time.Sleep(100 * time.Millisecond)
	k.together(time.Second, second, pages[1], pages[2])
}

// Two tabs of a member come in at the same moment. Exactly one has the seat in
// the end, and the group has the state of that one.
func TestTwoTabsAtOnceLeaveOneInTheGroup(t *testing.T) {
	k := newGroupTalk(t, true)
	stays := k.members(1)[0]
	for range 8 {
		member := k.member()
		tabs := []*groupPage{member, k.tabOf(member.user)}
		var both sync.WaitGroup
		for _, tab := range tabs {
			both.Go(func() { tab.join(nil) })
		}
		both.Wait()
		var out string
		k.until(5*time.Second, "one of two tabs is in the group", func() bool {
			out = k.apart([]*groupPage{stays, tabs[0]})
			return out == "" || k.apart([]*groupPage{stays, tabs[1]}) == ""
		})
		first, second := k.apart([]*groupPage{stays, tabs[0]}) == "", k.apart([]*groupPage{stays, tabs[1]}) == ""
		if first == second {
			t.Fatalf("first tab in: %t, second tab in: %t", first, second)
		}
		for _, tab := range tabs {
			tab.drop()
		}
		k.h.KickFromVoice(member.user)
		k.together(2*time.Second, stays)
	}
}

// A connection that drops for a moment comes back into the same state: no new
// key for anybody, and everybody sees the seat held meanwhile.
func TestAShortDropKeepsTheSeatAndTheState(t *testing.T) {
	k := newGroupTalk(t, false)
	pages := k.members(3)
	number := pages[0].standsAt()

	pages[1].drop()
	held := func(p *groupPage) bool { return p.seats[pages[1].user].Status == groupline.SeatHeld }
	k.until(time.Second, "the seat is held", func() bool { return pages[2].is(held) })
	pages[1].join(map[string]any{"resume": true})

	k.together(time.Second, pages...)
	if !pages[2].is(func(p *groupPage) bool { return p.number == number && !held(p) }) {
		t.Errorf("the group moved from %d to %d", number, pages[2].standsAt())
	}
}

// A page that drops again and again and comes back with its old key each time
// has to take a new one once it was away for 15 seconds in total. Else it could
// silence all others, who count for how long it was missing.
func TestAPageThatDropsAgainAndAgainNeedsANewKey(t *testing.T) {
	k := newGroupTalk(t, false)
	pages := k.members(3)
	number := pages[0].standsAt()
	for i := range 3 {
		pages[1].drop()
		time.Sleep(5200 * time.Millisecond)
		pages[1].join(map[string]any{"resume": true})
		k.together(2*time.Second, pages...)
		if moved := pages[0].standsAt() > number; moved != (i == 2) {
			t.Fatalf("after drop %d the group moved: %t", i+1, moved)
		}
	}
}

// The seat of a dropped connection ends, and the group goes on without it. The
// time counts from the last sign of life, not from when the server noticed.
func TestASeatIsHeldFromTheLastSignOfLife(t *testing.T) {
	k := newGroupTalk(t, false)
	k.h.VoiceGrace = 4 * time.Second
	pages := k.members(3)

	pages[0].locked(func() { pages[0].frozen = true })
	time.Sleep(2500 * time.Millisecond) // nobody notices anything so far
	pages[0].drop()

	took := k.together(6*time.Second, pages[1], pages[2])
	if took > 3*time.Second {
		t.Errorf("the seat was held for %v after the drop, 2.5 s after the last sign of life", took)
	}
}

// A page whose scripts stand still still answers the server's pings, through
// its browser. It keeps its seat and its place in the group, but not the lead.
func TestAFrozenLeadPassesOnTheLead(t *testing.T) {
	k := newGroupTalk(t, false)
	k.h.PingInterval = 200 * time.Millisecond
	pages := k.members(3)
	pages[0].locked(func() { pages[0].frozen = true })

	took := k.until(8*time.Second, "another member leads", pages[1].leads)
	if took < 4*time.Second {
		t.Errorf("the lead passed on after %v already", took)
	}
	late := k.member()
	late.join(nil)
	k.until(2*time.Second, "a newcomer is let in", func() bool {
		return k.apart([]*groupPage{pages[1], pages[2], late}) == "4 members in the state, want 3"
	})
}

// A lead that is there but does nothing holds a newcomer up for 5 seconds.
func TestALeadThatDoesNothingIsPassedBy(t *testing.T) {
	k := newGroupTalk(t, false)
	pages := k.members(3)
	pages[0].locked(func() { pages[0].idle = true })
	late := k.member()
	late.join(nil)

	took := k.together(7*time.Second, append(pages, late)...)
	if took < 4*time.Second {
		t.Errorf("somebody else did it after %v already", took)
	}
}

// The server restarts while members come in. Every state from before is worth
// nothing; the first page back founds a new group.
func TestAGroupStartsAnewAfterARestartInTheMiddle(t *testing.T) {
	k := newGroupTalk(t, false)
	pages := k.members(5)
	var run groupline.Run
	pages[0].locked(func() { run = pages[0].run })
	for range 5 {
		page := k.member()
		page.join(nil)
		pages = append(pages, page)
	}

	k.stop()
	k.until(5*time.Second, "all pages notice", func() bool {
		return !slices.ContainsFunc(pages, func(p *groupPage) bool { return p.is(func(p *groupPage) bool { return p.conn != nil }) })
	})
	k.start()
	var all sync.WaitGroup
	for _, page := range pages {
		all.Go(func() { page.join(map[string]any{"resume": true}) })
	}
	all.Wait()

	took := k.together(5*time.Second, pages...)
	if pages[0].is(func(p *groupPage) bool { return p.run == run }) {
		t.Error("the group before the restart goes on")
	}
	t.Logf("10 members share a new state %v after the restart", took.Round(time.Millisecond))
}

// Whoever sends more for the group than any page has to is disconnected, not
// ignored: a page may count on every message of its being heard.
func TestTooManyGroupMessagesEndTheConnection(t *testing.T) {
	k := newGroupTalk(t, false)
	pages := k.members(2)
	pages[1].locked(func() {
		for range 2*maxGroupPerSec + 2 { // over a change of the second
			pages[1].send(groupline.KindBeat, groupline.Beat{Heartbeat: []byte("beat")})
		}
	})

	k.until(2*time.Second, "the page is disconnected", func() bool {
		return pages[1].is(func(p *groupPage) bool { return p.conn == nil })
	})
	pages[1].join(map[string]any{"resume": true})
	k.together(2*time.Second, pages...)
}

func TestAJoinWithoutAPackageGetsNoSeat(t *testing.T) {
	k := newGroupTalk(t, false)
	page := k.member()

	page.join(map[string]any{"group": map[string]any{}})

	k.until(2*time.Second, "the page is refused", func() bool {
		return page.is(func(p *groupPage) bool { return p.kicked == "kicked media_unavailable" })
	})
	if inRoom(k.h, k.ch, page.user) {
		t.Error("the member is listed in the Talk")
	}
}
