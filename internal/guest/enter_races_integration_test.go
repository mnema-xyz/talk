//go:build integration

package guest

import (
	"context"
	"fmt"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/testutil/racetest"
)

const insideSQL = `SELECT COUNT(*) FROM guests WHERE ended_at IS NULL`

func (w *world) noGuests() {
	w.exec(`DELETE FROM guests`)
	w.exec(`DELETE FROM users WHERE is_guest`)
	w.exec(`DELETE FROM guest_links`)
	w.exec(`DELETE FROM audit_log`)
}

func TestFiftyAtOnceForTheLastPlace(t *testing.T) {
	w := newWorld(t)
	var l *Link
	racetest.Sweep(t, racetest.Rounds(3, 40), 50,
		func(int) { w.noGuests(); l = w.open(w.chat, 2); w.let(l, "Max", "first") },
		func(_, i int) error { _, err := w.enter(l, "Max", fmt.Sprint(i)); return err },
		func(round int, r racetest.Round) string {
			if n := w.count(insideSQL); n != 2 || r.Succeeded() != 1 {
				return fmt.Sprintf("round %d: %d guests are inside, %d came in", round, n, r.Succeeded())
			}
			return refusedWith(r, 409)
		}).FailOnViolation(t)
}

func TestManyAtOnceThroughThreeLinksStopAtThePlace(t *testing.T) {
	w := newWorld(t)
	var links []*Link
	racetest.Sweep(t, racetest.Rounds(3, 40), 24,
		func(int) {
			w.noGuests()
			links = []*Link{w.open(w.chat, 10), w.open(w.chat, 10), w.open(w.chat, 10)}
		},
		func(_, i int) error { _, err := w.enter(links[i%3], "Max", fmt.Sprint(i)); return err },
		func(round int, r racetest.Round) string {
			if n := w.count(insideSQL); n != maxAtPlace || r.Succeeded() != maxAtPlace {
				return fmt.Sprintf("round %d: %d guests are inside, %d came in", round, n, r.Succeeded())
			}
			if n := w.count(`SELECT COUNT(DISTINCT display_name) FROM users WHERE is_guest`); n != maxAtPlace {
				return fmt.Sprintf("round %d: ten guests have %d names", round, n)
			}
			return refusedWith(r, 409)
		}).FailOnViolation(t)
}

// Whoever is quicker: after a link is closed nobody is inside through it.
func TestClosingALinkWhileGuestsComeIn(t *testing.T) {
	w := newWorld(t)
	var l *Link
	racetest.Sweep(t, racetest.Rounds(8, 150), 6,
		func(int) { w.noGuests(); l = w.open(w.chat, 10); w.let(l, "Max", "first") },
		func(_, i int) error {
			if i == 0 {
				return w.api.closeLink(as(w.owner), w.owner, l.ID)
			}
			_, err := w.enter(l, "Max", fmt.Sprint(i))
			return err
		},
		func(round int, r racetest.Round) string {
			if n := w.count(insideSQL); n != 0 || r.Errs[0] != nil {
				return fmt.Sprintf("round %d: %d guests are inside, closing: %v", round, n, r.Errs[0])
			}
			return refusedWith(r, 404)
		}).FailOnViolation(t)
}

// Deleting the community's start channel changes the links to it and the
// settings, in the order in which their foreign keys were made. A restored
// backup makes them by name, the links first: then the delete holds the link
// and wants the settings, which an entry holds while it wants the link.
func TestTheChannelGoesWhileGuestsComeIn(t *testing.T) {
	w := newWorld(t)
	w.exec(`ALTER TABLE instance_settings DROP CONSTRAINT instance_settings_start_channel_id_fkey`)
	w.exec(`ALTER TABLE instance_settings ADD CONSTRAINT instance_settings_start_channel_id_fkey
		FOREIGN KEY (start_channel_id) REFERENCES channels(id) ON DELETE SET NULL`)
	var l *Link
	var ch uuid.UUID
	racetest.Sweep(t, racetest.Rounds(15, 200), 6,
		func(int) {
			w.noGuests()
			ch = w.channel("welcome", "text")
			w.exec(`UPDATE instance_settings SET start_channel_id = $1`, ch)
			l = w.open(ch, 10)
		},
		func(_, i int) error {
			if i == 0 {
				_, err := w.p.Exec(context.Background(), `DELETE FROM channels WHERE id = $1`, ch)
				return err
			}
			_, err := w.enter(l, "Max", fmt.Sprint(i))
			return err
		},
		func(round int, r racetest.Round) string {
			if r.Errs[0] != nil {
				return fmt.Sprintf("round %d: deleting the channel: %v", round, r.Errs[0])
			}
			return refusedWith(r, 404)
		}).FailOnViolation(t)
}

// A change of a guest that is under way when their visit ends is either stored
// before the end or refused, and neither waits for the other for ever.
func TestAChangeOfAGuestAgainstTheEndOfTheVisit(t *testing.T) {
	w := newWorld(t)
	var l *Link
	var max, msg uuid.UUID
	ctx := context.Background()
	racetest.Sweep(t, racetest.Rounds(15, 200), 5,
		func(int) {
			w.noGuests()
			l = w.open(w.chat, 10)
			max = w.let(l, "Max", "a")
			msg = w.id(`INSERT INTO messages (channel_id, user_id, content) VALUES ($1, $2, 'x') RETURNING id`, w.chat, w.owner.ID)
		},
		func(_, i int) error {
			if i == 0 {
				return w.api.closeLink(as(w.owner), w.owner, l.ID)
			}
			// As a reaction does it: the check first, then a row that names the guest.
			return pgx.BeginFunc(ctx, w.p, func(tx pgx.Tx) error {
				if err := StillHere(ctx, tx, max); err != nil {
					return err
				}
				_, err := tx.Exec(ctx, `INSERT INTO message_reactions (message_id, user_id, emoji, created_at) VALUES ($1, $2, $3, clock_timestamp())`, msg, max, fmt.Sprint(i))
				return err
			})
		},
		func(round int, r racetest.Round) string {
			if r.Errs[0] != nil {
				return fmt.Sprintf("round %d: closing: %v", round, r.Errs[0])
			}
			if n := w.count(`SELECT COUNT(*) FROM message_reactions r JOIN guests g ON g.user_id = r.user_id WHERE r.created_at > g.ended_at`); n != 0 {
				return fmt.Sprintf("round %d: %d reactions were given after the end", round, n)
			}
			return refusedWith(r, 401)
		}).FailOnViolation(t)
}
