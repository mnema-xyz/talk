//go:build integration

package ws

import (
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// guests lets n people into the Talk over one link of host's.
func (k *groupTalk) guests(n int, host uuid.UUID) []*groupPage {
	k.t.Helper()
	k.t.Cleanup(perm.OpenGuestsForTests(perm.GuestsOpen{Talk: true}))
	exec := func(sql string, args ...any) {
		k.t.Helper()
		if _, err := k.p.Exec(k.t.Context(), sql, args...); err != nil {
			k.t.Fatal(err)
		}
	}
	link := uuid.New()
	exec(`INSERT INTO guest_links (id, code, scope, channel_id, created_by, max_guests, expires_at)
		VALUES ($1, 'x7Kp2mQa', 'talk', $2, $3, 10, NOW() + INTERVAL '1 hour')`, link, k.ch, host)
	var pages []*groupPage
	for range n {
		id := perm.NewGuestID()
		exec(`INSERT INTO users (id, username, display_name, password_hash, is_guest) VALUES ($1, 'guest-' || $2, 'Max', '!guest', TRUE)`, id, id.String()[:8])
		exec(`INSERT INTO guests (user_id, link_id) VALUES ($1, $2)`, id, link)
		page := k.tabOf(id)
		page.guest = true
		pages = append(pages, page)
	}
	k.h.Perms.Invalidate()
	return pages
}

func (k *groupTalk) comeIn(pages []*groupPage) {
	k.t.Helper()
	for _, p := range pages {
		p.join(nil)
		k.until(10*time.Second, "the guest is seated", func() bool { return p.is(func(p *groupPage) bool { return p.room }) })
	}
}

// Ten guests of one link hold the state and do nothing, the one member beside
// them sleeps, and a new member comes: the group is given up for their sake
// (doc/talk-lead.md, "Guests"). Over real sockets; the rule alone, with every
// order of messages, is in groupline.
func TestTenHostileGuestsAndASleepingMemberDoNotKeepAMemberOut(t *testing.T) {
	k := newGroupTalk(t, false)
	mia := k.members(1)[0]
	guests := k.guests(10, mia.user)
	k.comeIn(guests)
	k.together(20*time.Second, append([]*groupPage{mia}, guests...)...)
	if !mia.leads() {
		t.Error("a guest leads although a member can")
	}
	for _, g := range guests {
		g.locked(func() { g.idle = true })
	}
	mia.locked(func() { mia.frozen = true })

	nora := k.member()
	nora.join(nil)
	k.until(20*time.Second, "the new member has a key", func() bool { return nora.is(func(p *groupPage) bool { return p.state != nil }) })
	var after time.Duration
	nora.locked(func() { after = nora.inAfter })
	t.Logf("the new member has a key after %v", after.Round(100*time.Millisecond))
	if after > 11*time.Second {
		t.Errorf("the new member waits %v, more than 11 s", after)
	}
	if !nora.leads() {
		t.Error("the member who came does not lead")
	}
}

// The member goes and a guest leads; the lead goes back as soon as a member can.
func TestAGuestLeadsOnlyUntilAMemberCan(t *testing.T) {
	k := newGroupTalk(t, false)
	mia := k.members(1)[0]
	guests := k.guests(2, mia.user)
	k.comeIn(guests)
	k.together(10*time.Second, append([]*groupPage{mia}, guests...)...)
	mia.locked(func() { mia.write(events.ClientVoiceLeave, map[string]any{}) })
	k.together(10*time.Second, guests...)
	nora := k.member()
	nora.join(nil)
	k.together(10*time.Second, append([]*groupPage{nora}, guests...)...)
	k.until(5*time.Second, "the member leads", nora.leads)
}

// The server restarts under a member and guests, and everybody is back at once.
func TestARestartWithGuestsInside(t *testing.T) {
	k := newGroupTalk(t, false)
	members := k.members(2)
	guests := k.guests(4, members[0].user)
	k.comeIn(guests)
	all := append(append([]*groupPage{}, members...), guests...)
	k.together(20*time.Second, all...)

	k.stop()
	k.start()
	var back sync.WaitGroup
	for _, p := range all {
		back.Go(func() { p.join(map[string]any{"resume": true}) })
	}
	back.Wait()
	took := k.together(30*time.Second, all...)
	if !members[0].leads() && !members[1].leads() {
		t.Error("a guest leads after the restart although a member can")
	}
	if n := len(k.door.endings()); n != 0 {
		t.Errorf("%d guests were ended", n)
	}
	t.Logf("together again after %v", took.Round(100*time.Millisecond))
}
