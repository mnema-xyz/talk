//go:build integration

package guest

import (
	"context"
	"fmt"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/testutil/racetest"
)

const liveSQL = `SELECT COUNT(*) FROM guest_links WHERE created_by = $1 AND closed_at IS NULL AND expires_at > NOW()`

// refusedWith is "" when every failed call was refused with the status.
func refusedWith(r racetest.Round, code int) string {
	for i, err := range r.Errs {
		if err != nil && status(err) != code {
			return fmt.Sprintf("caller %d: %v", i, err)
		}
	}
	return ""
}

func TestTenLinksAtOnceStopAtTheLimit(t *testing.T) {
	w := newWorld(t)
	racetest.Sweep(t, racetest.Rounds(8, 150), 10,
		func(round int) {
			w.exec(`DELETE FROM guest_links`)
			w.exec(`DELETE FROM audit_log`)
			w.make(w.member, MakeRequest{ChannelID: w.talk})
		},
		func(round, i int) error {
			_, err := w.api.makeLink(as(w.member), w.member, MakeRequest{ChannelID: w.talk})
			return err
		},
		func(round int, r racetest.Round) string {
			if n := w.count(liveSQL, w.member.ID); n != maxLive || r.Succeeded() != maxLive-1 {
				return fmt.Sprintf("round %d: %d links are open, %d of ten calls succeeded", round, n, r.Succeeded())
			}
			return refusedWith(r, 409)
		}).FailOnViolation(t)
}

func TestTenLinksAtOnceStopAtTheLimitOfTheHour(t *testing.T) {
	w := newWorld(t)
	racetest.Sweep(t, racetest.Rounds(5, 100), 10,
		func(round int) {
			w.exec(`DELETE FROM guest_links`)
			w.exec(`DELETE FROM audit_log`)
			w.exec(`INSERT INTO audit_log (actor_id, action) SELECT $1, 'guest.link_create' FROM generate_series(1, $2)`, w.owner.ID, maxPerHour-2)
		},
		func(round, i int) error {
			_, err := w.api.makeLink(as(w.owner), w.owner, MakeRequest{ChannelID: w.talk})
			return err
		},
		func(round int, r racetest.Round) string {
			if n := w.links(); n != 2 || r.Succeeded() != 2 {
				return fmt.Sprintf("round %d: %d links are stored, %d calls succeeded", round, n, r.Succeeded())
			}
			return refusedWith(r, 429)
		}).FailOnViolation(t)
}

// Closing frees a place. However it meets the others: never more open links
// than allowed, the closed one is closed once, and its guest is out.
func TestClosingALinkAgainstMakingOnes(t *testing.T) {
	w := newWorld(t)
	var full *Link
	var max uuid.UUID
	racetest.Sweep(t, racetest.Rounds(8, 150), 6,
		func(round int) {
			w.exec(`DELETE FROM guests`)
			w.exec(`DELETE FROM guest_links`)
			w.exec(`DELETE FROM audit_log`)
			w.make(w.member, MakeRequest{ChannelID: w.talk})
			w.make(w.member, MakeRequest{ChannelID: w.talk})
			full = w.make(w.member, MakeRequest{ChannelID: w.talk})
			max = w.comeIn(full.ID)
		},
		func(round, i int) error {
			if i < 2 {
				return w.api.closeLink(as(w.member), w.member, full.ID)
			}
			_, err := w.api.makeLink(as(w.member), w.member, MakeRequest{ChannelID: w.talk})
			return err
		},
		func(round int, r racetest.Round) string {
			made := r.Succeeded() - 2
			if n := w.count(liveSQL, w.member.ID); n > maxLive || n != 2+made || r.Errs[0] != nil || r.Errs[1] != nil {
				return fmt.Sprintf("round %d: %d links are open, %d were made, closing: %v %v", round, n, made, r.Errs[0], r.Errs[1])
			}
			if n := w.count(`SELECT COUNT(*) FROM audit_log WHERE action = 'guest.link_close'`); n != 1 || w.inside(max) {
				return fmt.Sprintf("round %d: closed %d times, the guest is inside: %v", round, n, w.inside(max))
			}
			return refusedWith(r, 409)
		}).FailOnViolation(t)
}

// whileWaiting makes a link that has passed the first look and waits for the
// settings, commits the change in that moment and returns what became of it.
func (w *world) whileWaiting(req MakeRequest, change string, args ...any) error {
	w.t.Helper()
	ctx := context.Background()
	holder, err := w.p.Begin(ctx)
	if err != nil {
		w.t.Fatal(err)
	}
	defer func() { _ = holder.Rollback(ctx) }()
	if _, err := holder.Exec(ctx, `SELECT 1 FROM instance_settings FOR UPDATE`); err != nil {
		w.t.Fatal(err)
	}
	if _, err := holder.Exec(ctx, change, args...); err != nil {
		w.t.Fatal(err)
	}
	r := racetest.Together(2, func(i int) error {
		if i == 0 {
			_, err := w.api.makeLink(as(w.member), w.member, req)
			return err
		}
		if err := w.waitForLock(); err != nil {
			return err
		}
		return holder.Commit(ctx)
	})
	if r.Errs[1] != nil {
		w.t.Fatal(r.Errs[1])
	}
	return r.Errs[0]
}

// Everything is asked again once the link has the settings: what was right
// when the member pressed the button may be gone by then.
func TestTheMakerLosesTheRightWhileTheLinkIsMade(t *testing.T) {
	for name, tc := range map[string]struct {
		change string
		args   func(w *world) []any
		status int
	}{
		"nothing changes": {`SELECT 1`, nil, 0}, // control: the others are refused for their change
		"the right to invite is taken from @everyone": {`UPDATE roles SET permissions = $1 WHERE is_everyone`,
			func(*world) []any { return []any{int64(perm.DefaultEveryone &^ perm.CreateMemberInvites)} }, 403},
		"the member is timed out": {`UPDATE users SET timeout_until = NOW() + INTERVAL '1 hour' WHERE id = $1`,
			func(w *world) []any { return []any{w.member.ID} }, 403},
		"the member is banned": {`UPDATE users SET banned_at = NOW() WHERE id = $1`,
			func(w *world) []any { return []any{w.member.ID} }, 403},
		"the Talk is hidden": {`INSERT INTO permission_overwrites (channel_id, role_id, deny) SELECT $1, id, $2 FROM roles WHERE is_everyone`,
			func(w *world) []any { return []any{w.talk, int64(perm.ViewChannel)} }, 404},
		"a lockdown":             {`UPDATE instance_settings SET lockdown = TRUE`, nil, 409},
		"a pause":                {`UPDATE instance_settings SET guest_pause_until = NOW() + INTERVAL '1 hour'`, nil, 409},
		"guest links go off":     {`UPDATE instance_settings SET guest_links_enabled = FALSE`, nil, 403},
		"only managers may, now": {`UPDATE instance_settings SET guest_links_who = 'manage_invites'`, nil, 403},
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			var args []any
			if tc.args != nil {
				args = tc.args(w)
			}
			w.want(name, w.whileWaiting(MakeRequest{ChannelID: w.talk}, tc.change, args...), tc.status)
			want := 0
			if tc.status == 0 {
				want = 1
			}
			if n := w.links(); n != want {
				t.Fatalf("%d links are stored, want %d", n, want)
			}
		})
	}
}

// Deleting the channel new members land in clears it from the settings, which
// making a link holds: neither may wait for the other.
func TestTheChannelGoesWhileLinksToItAreMade(t *testing.T) {
	w := newWorld(t)
	var ch uuid.UUID
	racetest.Sweep(t, racetest.Rounds(15, 200), 6,
		func(round int) {
			w.exec(`DELETE FROM audit_log`)
			ch = w.channel("welcome", "text")
			w.exec(`UPDATE instance_settings SET start_channel_id = $1`, ch)
			w.api.Perms.Invalidate()
		},
		func(round, i int) error {
			if i == 0 {
				_, err := w.p.Exec(context.Background(), `DELETE FROM channels WHERE id = $1`, ch)
				return err
			}
			_, err := w.api.makeLink(as(w.owner), w.owner, MakeRequest{ChannelID: ch})
			return err
		},
		func(round int, r racetest.Round) string {
			if n := w.links(); n != 0 || r.Errs[0] != nil {
				return fmt.Sprintf("round %d: %d links are left, deleting: %v", round, n, r.Errs[0])
			}
			return refusedWith(r, 404)
		}).FailOnViolation(t)
}

// The deletion of an account holds the account and then takes its links. Who
// closes a link or sends a guest away in that moment must not hold the link and
// wait for the account.
func TestEndingVisitsWhileTheActorsAccountIsDeleted(t *testing.T) {
	for name, act := range map[string]func(w *world, l *Link, max uuid.UUID) error{
		"closing":      func(w *world, l *Link, _ uuid.UUID) error { return w.api.closeLink(as(w.member), w.member, l.ID) },
		"sending away": func(w *world, _ *Link, max uuid.UUID) error { return w.api.remove(as(w.member), w.member, max) },
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			l := w.make(w.member, MakeRequest{ChannelID: w.talk})
			max := w.comeIn(l.ID)
			ctx := context.Background()
			done := make(chan error, 1)
			err := pgx.BeginFunc(ctx, w.p, func(tx pgx.Tx) error {
				if _, err := tx.Exec(ctx, `SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, w.member.ID); err != nil {
					return err
				}
				go func() { done <- act(w, l, max) }()
				if err := w.waitForLock(); err != nil {
					return err
				}
				_, err := tx.Exec(ctx, `DELETE FROM guest_links WHERE created_by = $1`, w.member.ID)
				return err
			})
			if err != nil {
				t.Errorf("the deletion: %v", err)
			}
			w.want(name, <-done, 404)
		})
	}
}

// A change of a guest that is under way is stored before the visit ends: closing
// waits for it.
func TestClosingWaitsForWhatAGuestIsWriting(t *testing.T) {
	w := newWorld(t)
	l := w.make(w.member, MakeRequest{ChannelID: w.talk})
	max := w.comeIn(l.ID)
	ctx := context.Background()
	done := make(chan error, 1)
	err := pgx.BeginFunc(ctx, w.p, func(tx pgx.Tx) error {
		if err := StillHere(ctx, tx, max); err != nil {
			return err
		}
		go func() { done <- w.api.closeLink(as(w.member), w.member, l.ID) }()
		if err := w.waitForLock(); err != nil {
			return err
		}
		select {
		case err := <-done:
			t.Errorf("closed while the guest was writing: %v", err)
		default:
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	w.want("closing", <-done, 0)
}
