//go:build integration

package ws

import (
	"runtime"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/events/eventstest"
	"github.com/mnema-xyz/talk/v4/internal/ws/groupline"
)

// crowd is n members at once, without their single inserts.
func (k *groupTalk) crowd(n int) []*groupPage {
	k.t.Helper()
	ids := make([]uuid.UUID, n)
	for i := range ids {
		ids[i] = uuid.New()
	}
	if _, err := k.p.Exec(k.t.Context(), `INSERT INTO users(id,username,display_name,password_hash,role)
		SELECT id, 'crowd-' || left(id::text, 20), 'Crowd', 'unused-test-hash', 'user' FROM unnest($1::uuid[]) AS id`, ids); err != nil {
		k.t.Fatal(err)
	}
	pages := make([]*groupPage, n)
	for i, id := range ids {
		pages[i] = k.tabOf(id)
	}
	return pages
}

// joinAll lets the pages come in together. At most 50 connect in the same
// instant: a Mac keeps 128 connections waiting to be accepted and refuses more.
func joinAll(pages []*groupPage) {
	var all sync.WaitGroup
	connecting := make(chan struct{}, 50)
	for _, p := range pages {
		all.Go(func() {
			connecting <- struct{}{}
			defer func() { <-connecting }()
			p.join(nil)
		})
	}
	all.Wait()
}

// The largest Talk there is, with the largest commits there are: all come in
// at once, the lead is kicked, somebody drops and comes back, the server
// restarts. One more than 150 does not get in.
func TestATalkOf150Members(t *testing.T) {
	k := newGroupTalk(t, false)
	k.size = groupline.MaxCommit // and 48 KiB for the welcome
	pages := k.crowd(maxTalkMembers)
	joinAll(pages)
	t.Logf("150 members came in: together after %v", k.together(time.Minute, pages...).Round(time.Millisecond))

	extra := k.member()
	extra.join(nil)
	k.until(3*time.Second, "the Talk is full", func() bool {
		return extra.is(func(p *groupPage) bool { return p.kicked == "kicked room_full" })
	})

	lead := slices.IndexFunc(pages, (*groupPage).leads)
	k.h.KickFromChannel(pages[lead].user, k.ch)
	rest := slices.Delete(slices.Clone(pages), lead, lead+1)
	t.Logf("the lead was kicked: a new key for all others after %v", k.together(10*time.Second, rest...).Round(time.Millisecond))

	rest[70].drop()
	rest[70].join(map[string]any{"resume": true})
	k.together(10*time.Second, rest...)

	var before runtime.MemStats
	runtime.ReadMemStats(&before)
	k.stop()
	k.until(10*time.Second, "all pages notice the restart", func() bool {
		return !slices.ContainsFunc(rest, func(p *groupPage) bool { return p.is(func(p *groupPage) bool { return p.conn != nil }) })
	})
	k.start()
	joinAll(rest)
	t.Logf("restart: 149 members share a new state after %v; heap %d MiB", k.together(time.Minute, rest...).Round(time.Millisecond), before.HeapInuse>>20)
	for i, p := range rest {
		if p.is(func(p *groupPage) bool { return slices.Contains(p.refused, groupline.TooLarge) }) {
			t.Errorf("page %d: a commit of the largest size was refused", i)
		}
	}
}

// One member does not read what it is sent. It costs a bounded amount of
// memory, is disconnected, and holds nobody up; what it did get has no gap
// (the pages check the numbers). Afterwards it comes back.
func TestASlowReaderIsDisconnectedAndHoldsNobodyUp(t *testing.T) {
	k := newGroupTalk(t, false)
	k.size = groupline.MaxCommit
	pages := k.members(4)
	slow := pages[2]
	stuck := make(chan struct{})
	slow.locked(func() { slow.stuck = stuck })
	conn := k.h.clientsOf(slow.user)[0]

	big := eventstest.Named("test_event", string(make([]byte, 32<<10)))
	cut := false
	for range 2000 { // the network's own buffers take some megabytes first
		k.h.BroadcastChannel(k.ch, big)
		if cut = conn.closing.Load(); cut {
			break
		}
		if waiting := conn.queued.Load(); waiting > maxQueuedBytes+64<<10 {
			t.Fatalf("%d bytes wait for a connection that does not read", waiting)
		}
		time.Sleep(time.Millisecond)
	}
	if !cut {
		t.Fatal("a connection that does not read was never closed")
	}

	late := k.member()
	late.join(nil)
	k.until(2*time.Second, "a newcomer is let in meanwhile", func() bool {
		return late.is(func(p *groupPage) bool { return p.state != nil })
	})
	close(stuck)
	slow.locked(func() { slow.stuck = nil })
	k.until(5*time.Second, "the slow page notices", func() bool {
		return slow.is(func(p *groupPage) bool { return p.conn == nil })
	})
	slow.join(map[string]any{"resume": true})
	k.together(3*time.Second, append(pages, late)...)
}
