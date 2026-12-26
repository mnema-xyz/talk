//go:build integration

package guest

import (
	"context"
	"maps"
	"testing"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

func TestClosingALinkEndsTheVisitsOfItsGuestsAndOfNobodyElse(t *testing.T) {
	w := newWorld(t)
	l, other := w.make(w.member, MakeRequest{ChannelID: w.talk}), w.make(w.member, MakeRequest{ChannelID: w.talk})
	max, mia, elsewhere, member := w.comeIn(l.ID), w.comeIn(l.ID), w.comeIn(other.ID), w.comeIn(l.ID)
	w.exec(`UPDATE guests SET signup_by = $2 WHERE user_id = $1`, max, w.member.ID)
	// One became a member; the row of the visit is a leftover here, so that
	// only the account can tell.
	w.exec(`UPDATE users SET is_guest = FALSE WHERE id = $1`, member)
	if !w.inside(max) || !w.inside(mia) || !w.inside(elsewhere) {
		t.Fatal("control: the guests are not there to begin with")
	}

	if err := w.api.closeLink(as(w.member), w.member, l.ID); err != nil {
		t.Fatal(err)
	}
	if w.inside(max) || w.inside(mia) || !w.inside(elsewhere) {
		t.Errorf("inside after closing: %v %v, of the other link: %v", w.inside(max), w.inside(mia), w.inside(elsewhere))
	}
	if n := w.count(`SELECT COUNT(*) FROM guests JOIN users u ON u.id = user_id
		WHERE user_id = ANY($1) AND ended_at IS NOT NULL AND signup_by IS NULL AND token_version = 1`, []uuid.UUID{max, mia}); n != 2 {
		t.Errorf("%d of 2 visits are ended for good", n)
	}
	if n := w.count(`SELECT COUNT(*) FROM guests JOIN users u ON u.id = user_id
		WHERE user_id = ANY($1) AND ended_at IS NULL AND token_version = 0`, []uuid.UUID{elsewhere, member}); n != 2 {
		t.Error("somebody else was ended too")
	}
	if w.gone.waitFor(max) != 1 || w.gone.waitFor(mia) != 1 || w.gone.count() != 2 {
		t.Error("the connections of the two are not closed, or those of others are")
	}
	if want := map[uuid.UUID]string{max: wire.GuestLinkClosed, mia: wire.GuestLinkClosed}; !maps.Equal(w.rooms.out, want) {
		t.Errorf("taken out: %v, want %v", w.rooms.out, want)
	}

	// Once more changes nothing.
	if err := w.api.closeLink(as(w.member), w.member, l.ID); err != nil {
		t.Fatal(err)
	}
	if n := w.count(`SELECT COUNT(*) FROM audit_log WHERE action = 'guest.link_close' AND (details->>'guests_ended')::int = 2`); n != 1 || len(w.rooms.out) != 2 {
		t.Errorf("closing twice: %d entries, taken out %v", n, w.rooms.out)
	}
}

func TestALinkThatRanOutKeepsItsGuestsUntilItIsClosed(t *testing.T) {
	w := newWorld(t)
	l, empty := w.make(w.member, MakeRequest{ChannelID: w.talk}), w.make(w.member, MakeRequest{ChannelID: w.chat})
	max := w.comeIn(l.ID)
	w.exec(`UPDATE guest_links SET created_at = NOW() - INTERVAL '5 hours', expires_at = NOW() - INTERVAL '1 hour'`)
	snap, err := w.api.Perms.Snapshot(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	links, err := openLinks(context.Background(), w.p, snap, &w.member.ID)
	if err != nil || len(links) != 1 || links[0].ID != l.ID || links[0].Guests != 1 {
		t.Fatalf("listed: %+v %v (the empty one is %s)", links, err, empty.ID)
	}
	if !w.inside(max) {
		t.Fatal("the guest is out although only the link ran out")
	}
	if err := w.api.closeLink(as(w.member), w.member, l.ID); err != nil || w.inside(max) {
		t.Fatalf("closing it: %v, still inside: %v", err, w.inside(max))
	}
}

func TestWhoMayCloseALink(t *testing.T) {
	w := newWorld(t)
	stranger, manager := perm.Subject{ID: w.user("ben", "user")}, perm.Subject{ID: w.user("mia", "user")}
	w.give(manager, perm.CreateInvites)
	open, hidden := w.make(w.member, MakeRequest{ChannelID: w.talk}), w.make(w.member, MakeRequest{ChannelID: w.chat})
	w.hide(w.chat)
	closing := func(sub perm.Subject, id uuid.UUID) error { return w.api.closeLink(as(sub), sub, id) }

	w.want("an unknown link", closing(w.owner, uuid.New()), 404)
	w.want("another member", closing(stranger, open.ID), 404)
	w.want("a manager who does not see the channel", closing(manager, hidden.ID), 404)
	w.want("the maker who lost sight of the channel", closing(w.member, hidden.ID), 0)
	w.want("a manager", closing(manager, open.ID), 0)
	w.want("another member, once it is closed", closing(stranger, open.ID), 404)
	if n := w.count(`SELECT COUNT(*) FROM guest_links WHERE closed_at IS NULL`); n != 0 {
		t.Fatalf("%d links are open", n)
	}
}

func TestTheListSaysWhichLinksWork(t *testing.T) {
	w := newWorld(t)
	w.make(w.owner, MakeRequest{ChannelID: w.talk})
	l := w.make(w.member, MakeRequest{ChannelID: w.talk})
	list := func(maker *uuid.UUID) map[uuid.UUID]Link {
		t.Helper()
		snap, err := w.api.Perms.Snapshot(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		links, err := openLinks(context.Background(), w.p, snap, maker)
		if err != nil {
			t.Fatal(err)
		}
		out := map[uuid.UUID]Link{}
		for _, l := range links {
			out[l.ID] = l
		}
		return out
	}
	if own := list(&w.member.ID); len(own) != 1 || own[l.ID].Code != l.Code || !own[l.ID].Works {
		t.Fatalf("the maker sees %+v", own)
	}
	all := list(nil)
	if len(all) != 2 || !all[l.ID].Works {
		t.Fatalf("the admins see %+v", all)
	}
	for _, l := range all {
		if l.Code != "" {
			t.Fatal("the admins get a code")
		}
	}
	w.exec(`UPDATE users SET banned_at = NOW() WHERE id = $1`, w.member.ID)
	w.api.Perms.Invalidate()
	if list(nil)[l.ID].Works {
		t.Error("the link of a banned member works")
	}
	w.exec(`UPDATE users SET banned_at = NULL WHERE id = $1`, w.member.ID)
	w.everyone(perm.DefaultEveryone &^ perm.CreateMemberInvites)
	if own := list(&w.member.ID); own[l.ID].Works || own[l.ID].Code != l.Code {
		t.Errorf("after the right is gone: %+v", own)
	}
}
