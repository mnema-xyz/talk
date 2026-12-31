//go:build integration

package round

import (
	"context"
	"errors"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/userdata"
)

func TestARoundIsAnnouncedOnceWhenEnoughAreIn(t *testing.T) {
	f := newFixture(t)
	msg := f.ask(f.asker, f.text, 2)
	u := f.members(3)
	steps := []struct {
		user *int
		in   bool
		want Tally
	}{
		{ptr(0), true, Tally{In: 1, Needed: 2}},
		{ptr(0), true, Tally{In: 1, Needed: 2}},
		{ptr(1), true, Tally{In: 2, Needed: 2, Announce: true}},
		{ptr(1), false, Tally{In: 1, Needed: 2}},
		{ptr(1), true, Tally{In: 2, Needed: 2}},
		{ptr(2), true, Tally{In: 3, Needed: 2}},
		{ptr(2), false, Tally{In: 2, Needed: 2}},
		{ptr(2), false, Tally{In: 2, Needed: 2}},
	}
	for i, s := range steps {
		if got := f.say(u[*s.user], msg, s.in); got != s.want {
			t.Fatalf("step %d: %+v, want %+v", i, got, s.want)
		}
	}
}

func ptr(i int) *int { return &i }

func TestFiftyYesesAtOnceAnnounceOnce(t *testing.T) {
	f := newFixture(t)
	msg := f.ask(f.asker, f.text, 3)
	users := f.members(50)
	tallies := make([]Tally, len(users))
	for _, err := range together(len(users), func(i int) (err error) {
		tallies[i], err = f.service().Answer(context.Background(), users[i], f.text, msg, true)
		return err
	}) {
		if err != nil {
			t.Fatal(err)
		}
	}
	announced := 0
	for _, tally := range tallies {
		if tally.Announce {
			announced++
		}
	}
	if announced != 1 {
		t.Fatalf("announced %d times", announced)
	}
	if n := f.count(`SELECT COUNT(*) FROM round_answers`); n != 50 {
		t.Fatalf("answers: %d", n)
	}
}

// slowSocket holds the first card it is given until release is closed.
type slowSocket struct {
	*events.Recorder
	held             atomic.Bool
	holding, release chan struct{}
}

func (s *slowSocket) BroadcastChannel(ch uuid.UUID, ev events.Event) {
	if _, card := ev.(Update); card && s.held.CompareAndSwap(false, true) {
		close(s.holding)
		<-s.release
	}
	s.Recorder.BroadcastChannel(ch, ev)
}

// The first card was read before the second yes. Pages keep the last card they
// get, so the second must not overtake it.
func TestTheLastCardSentIsTheNewest(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	socket := &slowSocket{Recorder: f.seen, holding: make(chan struct{}), release: make(chan struct{})}
	s := NewService(&Service{DB: f.p, Perms: perm.NewService(f.p), Events: socket, Push: f.phone})
	msg := f.ask(f.asker, f.text, 5)
	u := f.members(2)
	f.say(u[0], msg, true)
	f.seen.Take()
	second := make(chan struct{})
	for _, err := range together(3, func(i int) error {
		if i == 0 {
			_, err := s.publish(ctx, f.text, msg)
			return err
		}
		<-socket.holding
		if i == 1 {
			defer close(second)
			f.say(u[1], msg, true)
			_, err := s.publish(ctx, f.text, msg)
			return err
		}
		select { // it overtakes, or it waits
		case <-second:
		case <-time.After(time.Second):
		}
		close(socket.release)
		return nil
	}) {
		if err != nil {
			t.Fatal(err)
		}
	}
	var in []int
	for _, e := range f.seen.Take() {
		if c, ok := e.Payload.(Update); ok {
			in = append(in, len(c.Round.In))
		}
	}
	if !slices.Equal(in, []int{1, 2}) {
		t.Fatalf("the cards were sent with %v in", in)
	}
}

func TestAHundredAreTheMost(t *testing.T) {
	f := newFixture(t)
	msg := f.ask(f.asker, f.text, 50)
	users := f.members(MaxIn + 5)
	refused := 0
	for _, err := range together(len(users), func(i int) error {
		_, err := f.service().Answer(context.Background(), users[i], f.text, msg, true)
		return err
	}) {
		switch {
		case errors.Is(err, errFull):
			refused++
		case err != nil:
			t.Fatal(err)
		}
	}
	if n := f.count(`SELECT COUNT(*) FROM round_answers`); n != MaxIn || refused != 5 {
		t.Fatalf("%d in, %d refused", n, refused)
	}
}

func TestWhoCannotAnswer(t *testing.T) {
	f := newFixture(t)
	msg := f.ask(f.asker, f.talk, 1) // the chat of a Talk, where a guest of it may write
	ctx := context.Background()
	for name, user := range outsiders(f) {
		if _, err := f.service().Answer(ctx, user, f.talk, msg, true); err == nil {
			t.Errorf("%s answered", name)
		}
	}
	if _, err := f.service().Answer(ctx, f.asker, f.talk, msg, true); !errors.Is(err, errOwnRound) {
		t.Errorf("the asker answered: %v", err)
	}
	member := f.members(1)[0]
	if _, err := f.service().Answer(ctx, member, f.text, msg, true); !errors.Is(err, errNotFound) {
		t.Errorf("answered through another channel: %v", err)
	}
	f.exec(`UPDATE users SET timeout_until = NOW() + INTERVAL '1 hour' WHERE id = $1`, member.ID)
	if _, err := f.service().Answer(ctx, member, f.talk, msg, true); err == nil {
		t.Error("answered in a timeout")
	}
	if n := f.count(`SELECT COUNT(*) FROM round_answers`); n != 0 {
		t.Errorf("answers: %d", n)
	}
}

func TestARoundThatIsOverTakesNoAnswer(t *testing.T) {
	for name, c := range map[string]struct {
		change string
		want   error
	}{
		"called off":            {`UPDATE rounds SET off_at = clock_timestamp()`, errOver},
		"ended":                 {`UPDATE rounds SET ended_at = clock_timestamp()`, errOver},
		"two hours after start": {`UPDATE rounds SET start_time = clock_timestamp() - INTERVAL '2 hours'`, errOver},
		"message deleted":       {`DELETE FROM messages`, errNotFound},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			msg := f.ask(f.asker, f.text, 1)
			f.exec(c.change)
			if _, err := f.service().Answer(context.Background(), f.members(1)[0], f.text, msg, true); !errors.Is(err, c.want) {
				t.Fatalf("answer: %v, want %v", err, c.want)
			}
		})
	}
}

// erase runs the package's erasure of one account as the account handler
// does: with the row of the account locked, until the commit of the caller.
func (f *fixture) erase(ctx context.Context, user uuid.UUID) error {
	tx, err := f.p.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := eraseIn(ctx, tx, user); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func eraseIn(ctx context.Context, tx pgx.Tx, user uuid.UUID) error {
	if _, err := tx.Exec(ctx, `SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, user); err != nil {
		return err
	}
	steps := (accountData{}).Erase()
	userdata.SortSteps(steps)
	for _, s := range steps {
		if _, err := tx.Exec(ctx, s.SQL, user); err != nil {
			return err
		}
	}
	_, err := tx.Exec(ctx, `UPDATE users SET deleted_at = NOW(), disabled_at = NOW() WHERE id = $1`, user)
	return err
}

func TestErasingSomebodyWhileAnswersComeIn(t *testing.T) {
	for name, asker := range map[string]bool{"the asker": true, "an answerer": false} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			msg := f.ask(f.asker, f.text, 3)
			users := f.members(20)
			f.say(users[0], msg, true)
			gone := users[0].ID
			if asker {
				gone = f.asker.ID
			}
			ctx := context.Background()
			errs := together(len(users), func(i int) error {
				if i == 0 {
					return f.erase(ctx, gone)
				}
				_, err := f.service().Answer(ctx, users[i], f.text, msg, true)
				return err
			})
			if errs[0] != nil {
				t.Fatalf("erasure: %v", errs[0])
			}
			for _, err := range errs[1:] {
				// The round of an erased asker is gone for those who come late.
				if err != nil && (!asker || !errors.Is(err, errNotFound)) {
					t.Fatalf("answer: %v", err)
				}
			}
			if n := f.count(`SELECT (SELECT COUNT(*) FROM round_answers WHERE user_id = $1) + (SELECT COUNT(*) FROM rounds WHERE created_by = $1)`, gone); n != 0 {
				t.Fatalf("%d rows of the erased account left", n)
			}
			want := 19
			if asker {
				want = 0
			}
			if n := f.count(`SELECT COUNT(*) FROM round_answers`); n != want {
				t.Fatalf("answers left: %d, want %d", n, want)
			}
		})
	}
}

func TestNothingNewNamesAnErasedAccount(t *testing.T) {
	f := newFixture(t)
	msg := f.ask(f.asker, f.text, 1)
	member := f.members(1)[0]
	ctx := context.Background()
	if err := f.erase(ctx, member.ID); err != nil {
		t.Fatal(err)
	}
	// Signed in before the erasure, arriving after it.
	if _, err := f.service().Answer(ctx, member, f.text, msg, true); err == nil {
		t.Error("an erased account answered")
	}
	if _, err := f.service().Create(ctx, member, f.text, input(1)); err == nil {
		t.Error("an erased account asked")
	}
	if n := f.count(`SELECT (SELECT COUNT(*) FROM round_answers) + (SELECT COUNT(*) FROM rounds WHERE created_by = $1)`, member.ID); n != 0 {
		t.Errorf("rows naming the erased account: %d", n)
	}
}

func TestTheExportHoldsOnesOwnRoundsAndAnswers(t *testing.T) {
	f := newFixture(t)
	in := input(2)
	in.TalkID = &f.talk
	msg, err := f.service().Create(context.Background(), f.asker, f.text, in)
	if err != nil {
		t.Fatal(err)
	}
	member := f.members(1)[0]
	f.say(member, msg.ID, true)
	f.say(f.members(1)[0], msg.ID, true)
	for _, c := range []struct {
		user    uuid.UUID
		role    string
		visible userdata.Channels
	}{
		{f.asker.ID, "asked", userdata.Channels{IDs: map[uuid.UUID]bool{f.text: true, f.talk: true}}},
		{member.ID, "in", userdata.Channels{IDs: map[uuid.UUID]bool{f.text: true}}},
	} {
		files, err := accountData{}.Export(context.Background(), f.p, c.user, c.visible, userdata.Limits{MaxRows: 10})
		if err != nil || len(files) != 1 {
			t.Fatal(files, err)
		}
		got, _, err := files[0].Build()
		if err != nil {
			t.Fatal(err)
		}
		rows := got.([]any)
		if len(rows) != 1 {
			t.Fatalf("%s: %d entries", c.role, len(rows))
		}
		r := rows[0].(exportedRound)
		if r.Role != c.role || r.Needed != 2 || *r.MessageID != msg.ID || *r.ChannelID != f.text || (r.TalkID != nil) != c.visible.Has(f.talk) {
			t.Fatalf("%s: %+v", c.role, r)
		}
	}
}

// An erasure of who asked holds their row while it takes their rounds, and a
// round that is being answered holds its own: whoever cannot get the one or the
// other in time changes nothing.
func TestAnAnswerThatCannotGetTheRoundInTimeChangesNothing(t *testing.T) {
	f := newFixture(t)
	msg := f.ask(f.asker, f.text, 2)
	member := f.member("late")
	for name, held := range map[string]string{
		"who asked": `SELECT 1 FROM users WHERE id = (SELECT created_by FROM rounds) FOR UPDATE`,
		"the round": `SELECT 1 FROM rounds FOR UPDATE`,
	} {
		holder, err := f.p.Begin(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		if _, err := holder.Exec(t.Context(), held); err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 500*time.Millisecond)
		_, err = f.service().Answer(ctx, member, f.text, msg, true)
		cancel()
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("%s is held: %v", name, err)
		}
		if err := holder.Rollback(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	if n := f.count(`SELECT COUNT(*) FROM round_answers`); n != 0 {
		t.Errorf("%d answers stored", n)
	}
}
