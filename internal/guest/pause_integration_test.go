//go:build integration

package guest

import (
	"context"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/raid"
)

func (w *world) enterAs(l *Link, name string) (uuid.UUID, error) {
	return w.enter(l, name, uuid.NewString())
}

func (w *world) pause(req PauseRequest) raid.GuestPause {
	w.t.Helper()
	p, err := w.api.pause(as(w.owner), w.owner, req)
	if err != nil {
		w.t.Fatal(err)
	}
	return p
}

func TestAPauseShutsTheDoorAndLeavesWhoIsInside(t *testing.T) {
	w := newWorld(t)
	l := w.make(w.member, MakeRequest{ChannelID: w.chat})
	max := w.comeIn(l.ID)
	opens := func() bool {
		t.Helper()
		out, err := w.api.check(context.Background(), l.Code)
		if err != nil {
			t.Fatal(err)
		}
		return out.Valid
	}
	p := w.pause(PauseRequest{Active: true, Hours: 2})
	if !p.Active || p.Until == nil || time.Until(*p.Until) < 119*time.Minute || time.Until(*p.Until) > 121*time.Minute {
		t.Errorf("two hours from now is %+v", p)
	}
	_, entering := w.enterAs(l, "Mia")
	w.want("coming in", entering, 409)
	_, making := w.api.makeLink(as(w.member), w.member, MakeRequest{ChannelID: w.chat})
	w.want("making a link", making, 409)
	if opens() || !w.inside(max) || w.over(max) {
		t.Errorf("the code opens: %t, the guest inside is still there: %t", opens(), w.inside(max))
	}
	// It ends by itself, and at a word.
	w.exec(`UPDATE instance_settings SET guest_pause_until = NOW() - INTERVAL '1 second'`)
	if p, err := raid.GetGuestPause(context.Background(), w.p); err != nil || p.Active || p.Until != nil || !opens() {
		t.Errorf("after its time: %+v %v, the code opens: %t", p, err, opens())
	}
	w.pause(PauseRequest{Active: true, Hours: 24})
	if p := w.pause(PauseRequest{}); p.Active || !opens() {
		t.Errorf("ended: %+v", p)
	}
	for name, req := range map[string]PauseRequest{
		"no hours": {Active: true}, "too many": {Active: true, Hours: 25}, "negative": {Active: true, Hours: -1},
		"all out without a pause": {RemoveGuests: true, Hours: 1},
	} {
		w.want(name, req.validate(), 400)
	}
}

// 50 guests over ten links in ten places: gone within a second, and for good.
func TestAllGuestsAreOutAtOnce(t *testing.T) {
	w := newWorld(t)
	var guests []uuid.UUID
	var links []*Link
	for i := range 10 {
		l := w.make(w.owner, MakeRequest{ChannelID: w.channel(fmt.Sprintf("talk %d", i), "voice")})
		links = append(links, l)
		for range 5 {
			guests = append(guests, w.comeIn(l.ID))
		}
	}
	start := time.Now()
	w.pause(PauseRequest{Active: true, RemoveGuests: true, Hours: 1})
	took := time.Since(start)
	if took > time.Second {
		t.Errorf("it took %v", took)
	}
	for _, g := range guests {
		if !w.over(g) || w.inside(g) || w.rooms.out[g] != wire.GuestLinkClosed {
			t.Fatalf("a guest is still there, told %q", w.rooms.out[g])
		}
	}
	w.pause(PauseRequest{})
	_, err := w.enterAs(links[0], "Max")
	w.want("coming back once the pause is over", err, 404)
	if n := w.count(`SELECT COUNT(*) FROM audit_log WHERE action = 'guest.all_out' AND details->>'links_closed' = '10' AND details->>'guests_ended' = '50'`); n != 1 {
		t.Error("the log does not say what was ended")
	}
	t.Logf("50 guests in %v", took.Round(time.Millisecond))
}

// Everything that touches links in the same moment. Whoever wins, afterwards no
// link is open and nobody is inside, and nothing ends in a deadlock.
func TestAllOutWhileOthersComeInAndThingsAreDeleted(t *testing.T) {
	for round := range 12 {
		w := newWorld(t)
		lounge := w.make(w.owner, MakeRequest{ChannelID: w.talk})
		links := []*Link{lounge, w.make(w.member, MakeRequest{ChannelID: w.talk}), w.make(w.member, MakeRequest{ChannelID: w.talk}),
			w.make(w.owner, MakeRequest{ChannelID: w.chat}), w.make(w.member, MakeRequest{ChannelID: w.chat}),
			w.make(w.owner, MakeRequest{ChannelID: w.forum, PostID: &w.post}), w.make(w.owner, MakeRequest{ChannelID: w.forum, PostID: &w.post})}
		for _, l := range links {
			w.comeIn(l.ID)
		}
		w.rooms.in[w.talk] = []uuid.UUID{w.owner.ID, w.member.ID}
		w.knocks(w.asking(w.talk, 5), "Tim", "t")
		question := w.question(w.owner)
		stays := w.comeIn(lounge.ID)
		w.exec(`UPDATE guests SET signup_asked_at = NOW(), signup_by = $2 WHERE user_id = $1`, stays, w.owner.ID)
		var signedUp error
		ctx, cancel := context.WithTimeout(context.WithValue(context.Background(), actorKey{}, w.owner.ID), 30*time.Second)
		exec := func(sql string, args ...any) func() error {
			return func() error { _, err := w.p.Exec(ctx, sql, args...); return err }
		}
		acts := map[string]func() error{
			"all out": func() error {
				_, err := w.api.pause(ctx, w.owner, PauseRequest{Active: true, RemoveGuests: true, Hours: 1})
				return err
			},
			"coming in":           func() error { _, err := w.enterAs(lounge, "Mia"); return err },
			"coming in elsewhere": func() error { _, err := w.enterAs(links[3], "Ben"); return err },
			"making a link":       func() error { _, err := w.api.makeLink(ctx, w.owner, MakeRequest{ChannelID: w.talk}); return err },
			"closing a link":      func() error { return w.api.closeLink(ctx, w.owner, lounge.ID) },
			"a yes":               func() error { return w.api.answer(ctx, w.owner, question.ID, true) },
			"a sign-up":           func() error { _, signedUp = w.signUp(stays, "tom"); return signedUp },
			"the sweep":           func() error { return w.api.sweep(ctx, nil) },
			"the channel goes":    exec(`DELETE FROM channels WHERE id = $1`, w.chat),
			"the post goes":       exec(`DELETE FROM messages WHERE id = $1`, w.post),
			"a maker goes": func() error {
				return pgx.BeginFunc(ctx, w.p, func(tx pgx.Tx) error {
					if _, err := tx.Exec(ctx, `SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, w.member.ID); err != nil {
						return err
					}
					_, err := tx.Exec(ctx, `DELETE FROM guest_links WHERE created_by = $1`, w.member.ID)
					return err
				})
			},
		}
		var all sync.WaitGroup
		for name, act := range acts {
			all.Go(func() {
				if err := act(); err != nil && status(err) == 0 {
					t.Errorf("round %d, %s: %v", round, name, err)
				}
			})
		}
		all.Wait()
		cancel()
		if n := w.count(`SELECT COUNT(*) FROM guest_links WHERE closed_at IS NULL`); n != 0 {
			t.Errorf("round %d: %d links are open", round, n)
		}
		// Whose link was deleted under them is the sweep's.
		if n := w.count(`SELECT COUNT(*) FROM guests WHERE ended_at IS NULL AND link_id IS NOT NULL`); n != 0 {
			t.Errorf("round %d: %d guests are inside", round, n)
		}
		if w.isMember(stays) != (signedUp == nil) {
			t.Errorf("round %d: a member: %t, the sign-up: %v", round, w.isMember(stays), signedUp)
		}
		w.sweep(nil)
		if n := w.count(`SELECT COUNT(*) FROM guests WHERE ended_at IS NULL`); n != 0 {
			t.Errorf("round %d: %d guests are left", round, n)
		}
	}
}

func TestTheMembersOfAPlaceSeeWhoCameAndOverWhoseLink(t *testing.T) {
	w := newWorld(t)
	read := func(ch uuid.UUID) (out ChannelGuests) {
		t.Helper()
		ctx := context.Background()
		var err error
		if out, err = w.api.channelGuests(ctx, ch); err != nil {
			t.Fatal(err)
		}
		return out
	}
	names := func(gs []ChannelGuest) (out []string) {
		for _, g := range gs {
			out = append(out, g.Name+" over "+g.LinkOwnerName)
		}
		return out
	}
	come := func(ch uuid.UUID, post *uuid.UUID, name string) uuid.UUID {
		t.Helper()
		id, err := w.enterAs(w.make(w.member, MakeRequest{ChannelID: ch, PostID: post}), name)
		if err != nil {
			t.Fatal(err)
		}
		w.exec(`UPDATE guest_links SET closed_at = NOW() WHERE closed_at IS NULL AND NOT EXISTS (SELECT 1 FROM guests WHERE link_id = guest_links.id)`)
		return id
	}
	max := come(w.chat, nil, "Max")
	if err := w.api.endVisit(context.Background(), max); err != nil {
		t.Fatal(err)
	}
	come(w.chat, nil, "Mia")
	w.exec(`UPDATE guest_links SET closed_at = NOW()`) // room for more of this member's
	come(w.forum, &w.post, "Ben")
	w.exec(`UPDATE guest_links SET closed_at = NOW()`)
	come(w.talk, nil, "Tim")

	if got := read(w.chat); !slices.Equal(names(got.Guests), []string{"Mia over anna"}) || !slices.Equal(names(got.Left), []string{"Max over anna"}) {
		t.Errorf("the chat: inside %v, left %v", names(got.Guests), names(got.Left))
	}
	if got := read(w.forum); len(got.Guests) != 1 || got.Guests[0].PostID == nil || *got.Guests[0].PostID != w.post {
		t.Errorf("the forum: %+v", got.Guests)
	}
	if got := read(w.talk); got.Guests == nil || len(got.Guests)+len(got.Left) != 0 {
		t.Errorf("the Talk: %+v", got)
	}
	w.exec(`UPDATE guests SET ended_at = NOW() - INTERVAL '8 days' WHERE ended_at IS NOT NULL`)
	if got := read(w.chat); len(got.Left) != 0 {
		t.Errorf("after eight days: %v", names(got.Left))
	}

	// One event for each visit, none in the Talk, to who sees the channel.
	var told []string
	for _, e := range w.events.Snapshot() {
		if e.Type != events.GuestArrived {
			t.Errorf("published %s", e.Type)
			continue
		}
		g := e.Payload.(wire.GuestArrived)
		if e.ChannelID != g.ChannelID || g.LinkOwner.ID != w.member.ID || g.At.IsZero() {
			t.Errorf("the event: %+v to %s", g, e.ChannelID)
		}
		told = append(told, g.User.Name)
	}
	if !slices.Equal(told, []string{"Max", "Mia", "Ben"}) {
		t.Errorf("members were told of %v", told)
	}
}

func TestAPauseIsToldToAdministrators(t *testing.T) {
	w := newWorld(t)
	w.pause(PauseRequest{Active: true, Hours: 1})
	w.pause(PauseRequest{})
	all := w.events.Snapshot()
	if len(all) != 2 || all[0].Type != events.GuestPause || all[0].Need != perm.Administrator ||
		!all[0].Payload.(wire.GuestPause).Active || all[0].Payload.(wire.GuestPause).Until == nil || all[1].Payload.(wire.GuestPause) != (wire.GuestPause{}) {
		t.Errorf("published %+v", all)
	}
}

// What takes links along when it is deleted holds itself first and then its
// links, in whatever order. All guests out has to wait for it before it holds
// a link itself.
func TestAllOutWaitsForADeletionBeforeItHoldsALink(t *testing.T) {
	for name, sql := range map[string]string{
		"the channel": `SELECT 1 FROM channels WHERE id = (SELECT channel_id FROM guest_links LIMIT 1) FOR UPDATE`,
		"the post":    `SELECT 1 FROM messages WHERE id = (SELECT post_id FROM guest_links LIMIT 1) FOR UPDATE`,
		"the maker":   `SELECT 1 FROM users WHERE id = (SELECT created_by FROM guest_links LIMIT 1) FOR UPDATE`,
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			for range 2 {
				w.comeIn(w.make(w.member, MakeRequest{ChannelID: w.forum, PostID: &w.post}).ID)
			}
			ctx := context.Background()
			done := make(chan error, 1)
			err := pgx.BeginFunc(ctx, w.p, func(tx pgx.Tx) error {
				for _, sql := range []string{sql, `DELETE FROM guest_links WHERE id = (SELECT max(id::text)::uuid FROM guest_links)`} {
					if _, err := tx.Exec(ctx, sql); err != nil {
						return err
					}
				}
				go func() {
					_, err := w.api.pause(as(w.owner), w.owner, PauseRequest{Active: true, RemoveGuests: true, Hours: 1})
					done <- err
				}()
				if err := w.waitForLock(); err != nil {
					return err
				}
				_, err := tx.Exec(ctx, `DELETE FROM guest_links`)
				return err
			})
			if err != nil {
				t.Errorf("the deletion: %v", err)
			}
			if err := <-done; err != nil {
				t.Errorf("all out: %v", err)
			}
		})
	}
}

// A database that does not answer: the list says so instead of being empty, and
// a guest who is in stays in, only unannounced.
func TestGuestsWhoCannotBeRead(t *testing.T) {
	w := newWorld(t)
	max := w.let(w.open(w.chat, 5), "Max", "a")
	told := len(w.events.Snapshot())
	gone, cancel := context.WithCancel(context.Background())
	cancel()
	if out, err := w.api.channelGuests(gone, w.chat); err == nil {
		t.Errorf("the list is %+v and no error", out)
	}
	w.api.announceArrival(gone, w.chat, max)
	if n := len(w.events.Snapshot()); n != told || !w.inside(max) {
		t.Errorf("%d events, inside: %t", n-told, w.inside(max))
	}
}
