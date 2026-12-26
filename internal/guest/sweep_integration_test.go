//go:build integration

package guest

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

func (w *world) sweep(wanted map[uuid.UUID]string) {
	w.t.Helper()
	if err := w.api.sweep(context.Background(), wanted); err != nil {
		w.t.Fatal(err)
	}
}

// over reports whether the visit is ended for good, account and all.
func (w *world) over(id uuid.UUID) bool {
	w.t.Helper()
	return w.count(`SELECT COUNT(*) FROM guests g JOIN users u ON u.id = g.user_id WHERE g.user_id = $1 AND g.ended_at IS NOT NULL AND u.token_version > 0`, id) == 1
}

// None of the statements below knows guests, and nobody drops the cached
// permissions: whatever took the ground away, the sweep finds it.
func TestTheSweepEndsEveryVisitThatHasNoGroundAnyMore(t *testing.T) {
	for name, tc := range map[string]struct {
		act  func(w *world, max uuid.UUID)
		want string // "": the visit goes on
	}{
		"nothing happened": {func(*world, uuid.UUID) {}, ""},
		"twelve hours": {func(w *world, max uuid.UUID) {
			w.exec(`UPDATE guests SET entered_at = NOW() - INTERVAL '12 hours' WHERE user_id = $1`, max)
		}, wire.GuestTimeOver},
		"half an hour without sign":  {func(w *world, max uuid.UUID) { w.absentFor(max, 30*time.Minute, time.Hour) }, wire.GuestOver},
		"not quite as long":          {func(w *world, max uuid.UUID) { w.absentFor(max, 29*time.Minute, time.Hour) }, ""},
		"the server has just begun":  {func(w *world, max uuid.UUID) { w.absentFor(max, 5*time.Hour, 29*time.Minute) }, ""},
		"the channel is deleted":     {func(w *world, _ uuid.UUID) { w.exec(`DELETE FROM channels WHERE id = $1`, w.forum) }, wire.GuestOver},
		"the post is deleted":        {func(w *world, _ uuid.UUID) { w.exec(`DELETE FROM messages WHERE id = $1`, w.post) }, wire.GuestOver},
		"the channel is hidden":      {func(w *world, _ uuid.UUID) { w.hide(w.forum) }, wire.GuestOver},
		"the maker is banned":        {func(w *world, _ uuid.UUID) { w.exec(`UPDATE users SET banned_at = NOW() WHERE id = $1`, w.member.ID) }, wire.GuestOver},
		"the maker is gone":          {func(w *world, _ uuid.UUID) { w.exec(`DELETE FROM users WHERE id = $1`, w.member.ID) }, wire.GuestOver},
		"the guest is banned":        {func(w *world, max uuid.UUID) { w.exec(`UPDATE users SET banned_at = NOW() WHERE id = $1`, max) }, wire.GuestOver},
		"their sessions are revoked": {func(w *world, max uuid.UUID) { w.exec(`UPDATE users SET token_version = 1 WHERE id = $1`, max) }, wire.GuestOver},
		"guests are switched off":    {func(w *world, _ uuid.UUID) { w.exec(`UPDATE instance_settings SET guest_links_enabled = FALSE`) }, wire.GuestOver},
		"only the link ran out": {func(w *world, _ uuid.UUID) {
			w.exec(`UPDATE guest_links SET created_at = NOW() - INTERVAL '5 hours', expires_at = NOW() - INTERVAL '1 hour'`)
		}, ""},
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			max := w.comeIn(w.make(w.member, MakeRequest{ChannelID: w.forum, PostID: &w.post}).ID)
			mia := w.comeIn(w.make(w.owner, MakeRequest{ChannelID: w.chat}).ID)
			if !w.inside(max) {
				t.Fatal("control: the guest is not there to begin with")
			}
			tc.act(w, max)
			w.sweep(nil)
			if w.over(max) != (tc.want != "") || w.rooms.out[max] != tc.want {
				t.Errorf("ended: %t, because of %q; want %q", w.over(max), w.rooms.out[max], tc.want)
			}
			if off := name == "guests are switched off"; w.over(mia) != off {
				t.Errorf("a guest of another link ended: %t", w.over(mia))
			}
			if tc.want != "" && w.gone.waitFor(max) != 1 {
				t.Error("the connections stay open")
			}
		})
	}
}

// absentFor has the guest give no sign for that long, on a server that runs
// for up.
func (w *world) absentFor(id uuid.UUID, long, up time.Duration) {
	w.exec(`UPDATE guests SET last_seen_at = NOW() - make_interval(secs => $2) WHERE user_id = $1`, id, long.Seconds())
	w.api.started = time.Now().Add(-up)
}

func TestAConnectedGuestIsNotAbsent(t *testing.T) {
	w := newWorld(t)
	max := w.comeIn(w.make(w.member, MakeRequest{ChannelID: w.chat}).ID)
	alive := func(version int) bool {
		t.Helper()
		ok, err := w.api.GuestAlive(context.Background(), max, version)
		if err != nil {
			t.Fatal(err)
		}
		return ok
	}
	seen := func() bool {
		return w.count(`SELECT COUNT(*) FROM guests WHERE user_id = $1 AND last_seen_at > NOW() - INTERVAL '10 seconds'`, max) == 1
	}
	w.absentFor(max, 50*time.Second, time.Hour)
	if !alive(0) || !seen() {
		t.Error("the check of the connection leaves no sign")
	}
	w.absentFor(max, 50*time.Second, time.Hour)
	w.api.GuestsLeft(context.Background(), max)
	if !seen() {
		t.Error("the end of the connection leaves no sign")
	}
	if alive(1) {
		t.Error("another token version is alive")
	}
	w.sweep(map[uuid.UUID]string{max: wire.GuestAlone})
	if alive(1) || alive(0) {
		t.Error("an ended visit is alive")
	}
	w.exec(`UPDATE guests SET last_seen_at = NOW() - INTERVAL '1 hour'`)
	w.api.GuestsLeft(context.Background(), max)
	if seen() {
		t.Error("a sign after the end of the visit")
	}
}

func TestAnEndingThatFailsIsDoneLater(t *testing.T) {
	w := newWorld(t)
	max := w.comeIn(w.make(w.member, MakeRequest{ChannelID: w.talk}).ID)
	w.api.EndSoon(wire.GuestAlone, max)
	wanted := w.api.ending.take()
	broken, cancel := context.WithCancel(context.Background())
	cancel()
	if err := w.api.sweep(broken, wanted); err == nil {
		t.Fatal("the sweep went through without a database")
	}
	w.api.ending.keep(wanted)
	w.api.EndSoon(wire.GuestOver, max) // a later reason does not replace the first
	w.sweep(w.api.ending.take())
	if !w.over(max) || w.rooms.out[max] != wire.GuestAlone {
		t.Errorf("ended: %t, because of %q", w.over(max), w.rooms.out[max])
	}
}

func TestRunEndsWhatItIsTold(t *testing.T) {
	w := newWorld(t)
	max := w.comeIn(w.make(w.member, MakeRequest{ChannelID: w.talk}).ID)
	ctx, cancel := context.WithCancel(context.Background())
	var done sync.WaitGroup
	done.Go(func() { w.api.Run(ctx) })
	w.api.Removed(max)
	if w.gone.waitFor(max) != 1 || !w.over(max) {
		t.Error("the visit goes on")
	}
	cancel()
	done.Wait()
}

func TestWhoMaySendAGuestAway(t *testing.T) {
	w := newWorld(t)
	sub := func(name string) perm.Subject { return perm.Subject{ID: w.user(name, "user")} }
	ben, kicker, usher := sub("ben"), sub("kim"), sub("uma")
	w.give(kicker, perm.KickMembers)
	w.give(usher, perm.DisconnectMembers)
	talk, chat := w.make(w.member, MakeRequest{ChannelID: w.talk}), w.make(w.member, MakeRequest{ChannelID: w.chat})
	for _, tc := range []struct {
		who  string
		by   perm.Subject
		link *Link
		code int
	}{
		{"another member", ben, talk, 404},
		{"the maker", w.member, talk, 0},
		{"a holder of Kick members", kicker, chat, 0},
		{"a holder of Disconnect members in a Talk", usher, talk, 0},
		{"the same in a chat", usher, chat, 404},
		{"the Owner", w.owner, chat, 0},
	} {
		w.exec(`UPDATE guest_links SET ask = FALSE`)
		max := w.comeIn(tc.link.ID)
		w.want(tc.who, w.api.remove(as(tc.by), tc.by, max), tc.code)
		asks := w.count(`SELECT COUNT(*) FROM guest_links WHERE id = $1 AND ask`, tc.link.ID) == 1
		logged := w.count(`SELECT COUNT(*) FROM audit_log WHERE action = 'guest.remove' AND details->>'guest_id' = $1`, max.String()) == 1
		if ok := tc.code == 0; w.over(max) != ok || asks != ok || logged != ok {
			t.Errorf("%s: ended %t, the link asks %t, logged %t", tc.who, w.over(max), asks, logged)
		}
	}
	w.hide(w.chat)
	w.want("a holder of Kick members who does not see the place", w.api.remove(as(kicker), kicker, w.comeIn(chat.ID)), 404)
	w.want("a member", w.api.remove(as(w.owner), w.owner, ben.ID), 404)
	max := w.comeIn(talk.ID)
	w.want("once", w.api.remove(as(w.owner), w.owner, max), 0)
	w.want("twice", w.api.remove(as(w.owner), w.owner, max), 404)
}

func TestAModeratorsWordEndsAGuestAndTouchesNoMember(t *testing.T) {
	w := newWorld(t)
	l := w.make(w.member, MakeRequest{ChannelID: w.talk})
	max, former := w.comeIn(l.ID), w.comeIn(l.ID)
	w.exec(`UPDATE users SET is_guest = FALSE WHERE id = $1`, former) // became a member; the row of the visit is a leftover
	w.api.Removed(max)
	w.api.Removed(former)
	w.api.Removed(w.owner.ID)
	w.sweep(w.api.ending.take())
	if !w.over(max) || w.rooms.out[max] != wire.GuestRemoved || w.count(`SELECT COUNT(*) FROM guest_links WHERE ask`) != 1 {
		t.Errorf("the guest: %t %q", w.over(max), w.rooms.out[max])
	}
	if n := w.count(`SELECT COUNT(*) FROM users WHERE token_version = 0 AND id = ANY($1)`, []uuid.UUID{former, w.owner.ID}); n != 2 {
		t.Error("a member was sent away")
	}
	if _, told := w.rooms.out[w.owner.ID]; told { // the hub itself leaves a former guest alone
		t.Error("the hub is told to take a member out")
	}
}

// Everything that can end a visit at once, while others come in: each guest is
// ended once, nobody waits for ever, and who came in stays.
func TestVisitsEndOnceHoweverManyWantIt(t *testing.T) {
	w := newWorld(t)
	for round := range 8 {
		l, other := w.make(w.owner, MakeRequest{ChannelID: w.talk}), w.make(w.owner, MakeRequest{ChannelID: w.talk})
		max, mia := w.comeIn(l.ID), w.comeIn(l.ID)
		ctx, cancel := context.WithTimeout(context.WithValue(context.Background(), actorKey{}, w.owner.ID), 30*time.Second)
		var all sync.WaitGroup
		var stays uuid.UUID
		for _, act := range []func() error{
			func() error { return w.api.closeLink(ctx, w.owner, l.ID) },
			func() error { return w.api.remove(ctx, w.owner, max) },
			func() error { return w.api.remove(ctx, w.owner, mia) },
			func() error { return w.api.endVisit(ctx, max) },
			func() error {
				return w.api.sweep(ctx, map[uuid.UUID]string{max: wire.GuestRemoved, mia: wire.GuestAlone})
			},
			func() error { return w.api.sweep(ctx, nil) },
			func() (err error) {
				stays, _, err = w.api.enter(ctx, entry{ticket: ticket{link: other.ID, channel: w.talk}, name: "Ben", address: uuid.NewString()})
				return err
			},
		} {
			all.Go(func() {
				if err := act(); err != nil && status(err) != 404 {
					t.Errorf("round %d: %v", round, err)
				}
			})
		}
		all.Wait()
		cancel()
		if !w.over(max) || !w.over(mia) {
			t.Errorf("round %d: ended once %t %t", round, w.over(max), w.over(mia))
		}
		w.sweep(nil)
		if w.over(stays) {
			t.Errorf("round %d: who came in meanwhile is out", round)
		}
		w.exec(`UPDATE guest_links SET closed_at = NOW()`)
		w.exec(`DELETE FROM audit_log`) // the makers' limit counts there
		w.exec(`UPDATE guests SET ended_at = COALESCE(ended_at, NOW()), entered_at = entered_at - INTERVAL '1 day'`)
		w.exec(`UPDATE guest_links SET created_at = created_at - INTERVAL '1 day', expires_at = expires_at - INTERVAL '1 day'`)
		w.api.Perms.Invalidate()
	}
}
