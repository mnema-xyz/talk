//go:build integration

package guest

import (
	"context"
	"fmt"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/testutil/racetest"
)

// signupRace has a guest who may sign up do it while something else happens.
// after looks at the result: whether they are a member, and what became of the
// other one.
func signupRace(t *testing.T, other func(w *world, id uuid.UUID) error, after func(w *world, id uuid.UUID, member bool, signup, other error) string) {
	t.Helper()
	w := newWorld(t)
	var max uuid.UUID
	racetest.Sweep(t, racetest.Rounds(12, 200), 2,
		func(int) {
			w.noGuests()
			w.exec(`DELETE FROM users WHERE taken_in_by IS NOT NULL`)
			w.exec(`UPDATE instance_settings SET guest_pause_until = NULL`)
			w.api.Perms.Invalidate()
			max = w.allowed("Max")
		},
		func(_, i int) error {
			if i == 0 {
				return other(w, max)
			}
			_, err := w.signUp(max, "max")
			return err
		},
		func(round int, r racetest.Round) string {
			member := w.isMember(max)
			if member != (r.Errs[1] == nil) {
				return fmt.Sprintf("round %d: a member: %t, the sign-up: %v", round, member, r.Errs[1])
			}
			if n := w.count(`SELECT COUNT(*) FROM guests WHERE user_id = $1`, max); member && n != 0 {
				return fmt.Sprintf("round %d: a member with a visit", round)
			}
			if why := after(w, max, member, r.Errs[1], r.Errs[0]); why != "" {
				return fmt.Sprintf("round %d: %s (sign-up: %v, the other: %v)", round, why, r.Errs[1], r.Errs[0])
			}
			return ""
		}).FailOnViolation(t)
}

// Taken back: whoever is first counts, and the other is told so.
func TestSigningUpAgainstTakingItBack(t *testing.T) {
	signupRace(t, func(w *world, id uuid.UUID) error { return w.api.takeBack(as(w.member), w.member, id) },
		func(_ *world, _ uuid.UUID, member bool, signup, other error) string {
			if member && status(other) != 404 || !member && (other != nil || status(signup) != 403) {
				return "both counted, or neither"
			}
			return ""
		})
}

func TestSigningUpAgainstBeingSentAway(t *testing.T) {
	signupRace(t, func(w *world, id uuid.UUID) error { return w.api.remove(as(w.owner), w.owner, id) },
		func(w *world, id uuid.UUID, member bool, signup, other error) string {
			if member && status(other) != 404 || !member && (other != nil || status(signup) != 401 && status(signup) != 403) {
				return "both counted, or neither"
			}
			if n := w.count(`SELECT COUNT(*) FROM guests WHERE user_id = $1 AND ended_at IS NULL`, id); n != 0 {
				return "the visit goes on"
			}
			return ""
		})
}

// All out comes before a sign-up or after it, never in between (that nobody
// becomes a member after it is TestAPauseThatIsFirstStopsTheSignup).
func TestSigningUpAgainstAllGuestsOut(t *testing.T) {
	signupRace(t, func(w *world, _ uuid.UUID) error {
		_, err := w.api.pause(as(w.owner), w.owner, PauseRequest{Active: true, RemoveGuests: true, Hours: 1})
		return err
	}, func(w *world, _ uuid.UUID, member bool, signup, other error) string {
		if other != nil || !member && status(signup) == 0 {
			return "one of them broke"
		}
		if n := w.count(insideSQL); n != 0 {
			return "somebody is still inside"
		}
		return ""
	})
}

// Two pages of one guest: the second finds no guest any more.
func TestSigningUpTwiceAtOnce(t *testing.T) {
	w := newWorld(t)
	var max uuid.UUID
	racetest.Sweep(t, racetest.Rounds(12, 200), 3,
		func(int) {
			w.noGuests()
			w.exec(`DELETE FROM users WHERE taken_in_by IS NOT NULL`)
			w.api.Perms.Invalidate()
			max = w.allowed("Max")
		},
		func(_, i int) error { _, err := w.signUp(max, fmt.Sprint("max", i)); return err },
		func(round int, r racetest.Round) string {
			if r.Succeeded() != 1 || !w.isMember(max) {
				return fmt.Sprintf("round %d: %d sign-ups counted", round, r.Succeeded())
			}
			return refusedWith(r, 401)
		}).FailOnViolation(t)
}

// The same in a fixed order: the pause is stored while the sign-up waits for
// the settings.
func TestAPauseThatIsFirstStopsTheSignup(t *testing.T) {
	w := newWorld(t)
	max := w.allowed("Max")
	ctx := context.Background()
	done := make(chan error, 1)
	err := pgx.BeginFunc(ctx, w.p, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `UPDATE instance_settings SET guest_pause_until = NOW() + INTERVAL '1 hour'`); err != nil {
			return err
		}
		go func() { _, err := w.signUp(max, "max"); done <- err }()
		return w.waitForLock()
	})
	if err != nil {
		t.Fatal(err)
	}
	w.want("the sign-up", <-done, 409)
	if w.isMember(max) {
		t.Error("somebody became a member during the pause")
	}
}

// A page that signs up at the very notice that the visit is over is too late,
// however the visit ended. The sweep does not run here: the ending counts
// before it is stored.
func TestTheNoticeOfAnEndingIsTooLateToSignUp(t *testing.T) {
	for name, end := range map[string]func(w *world, l *Link, id uuid.UUID) error{
		"taken out by a moderator": func(w *world, _ *Link, id uuid.UUID) error { w.api.Removed(id); return nil },
		"banned or disabled":       func(w *world, _ *Link, id uuid.UUID) error { w.api.AccountEnded(id); return nil },
		"sent away":                func(w *world, _ *Link, id uuid.UUID) error { return w.api.remove(as(w.owner), w.owner, id) },
		"link closed":              func(w *world, l *Link, _ uuid.UUID) error { return w.api.closeLink(as(w.owner), w.owner, l.ID) },
		"all out": func(w *world, _ *Link, _ uuid.UUID) error {
			return w.api.allOut(as(w.owner), w.owner)
		},
		"left": func(w *world, _ *Link, id uuid.UUID) error { return w.api.endVisit(context.Background(), id) },
		"twelve hours over": func(w *world, _ *Link, id uuid.UUID) error {
			w.exec(`UPDATE guests SET entered_at = NOW() - INTERVAL '13 hours' WHERE user_id = $1`, id)
			return w.api.sweep(context.Background(), nil)
		},
		"left alone, as the hub does it": func(w *world, _ *Link, id uuid.UUID) error {
			w.api.EndSoon(wire.GuestAlone, id)
			w.rooms.EndGuest(id, wire.GuestAlone)
			return nil
		},
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			l := w.open(w.chat, 10)
			max := w.let(l, "Max", "a")
			if err := w.api.askMembership(context.Background(), max); err != nil {
				t.Fatal(err)
			}
			if err := w.api.allow(as(w.member), w.member, max); err != nil {
				t.Fatal(err)
			}
			told := 0
			w.rooms.notice = func(id uuid.UUID) {
				told++
				_, err := w.signUp(id, "max")
				w.want("signing up at the notice", err, 401)
				_, err = w.api.visit(context.Background(), id, 0)
				w.want("looking at the visit", err, 401)
			}
			if err := end(w, l, max); err != nil {
				t.Fatal(err)
			}
			if told == 0 || w.isMember(max) {
				t.Errorf("told %d times, a member: %t", told, w.isMember(max))
			}
		})
	}
}

// Between the sweep taking an ending and storing it the visit is over as well.
func TestAnEndingCountsWhileItIsStored(t *testing.T) {
	e, id := newEndings(), uuid.New()
	e.add("x", []uuid.UUID{id})
	taken := e.take()
	if !e.has(id) {
		t.Error("forgotten while it is stored")
	}
	e.keep(taken)
	e.done()
	if !e.has(id) {
		t.Error("forgotten although it was not stored")
	}
	e.take()
	e.done()
	if e.has(id) {
		t.Error("kept for ever")
	}
}
