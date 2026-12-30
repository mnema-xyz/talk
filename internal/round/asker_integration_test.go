//go:build integration

package round

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
)

// card is the round as the channel sees it.
func (f *fixture) card(message uuid.UUID) core.Round {
	f.t.Helper()
	r, err := core.LoadRound(context.Background(), f.p, message)
	if err != nil || r == nil {
		f.t.Fatal(r, err)
	}
	return *r
}

func TestGoingAheadMakesThoseWhoAreInEnough(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	msg := f.ask(f.asker, f.text, 5)
	u := f.members(2)
	f.say(u[0], msg, true)
	f.say(u[1], msg, true)
	if err := f.service().GoAhead(ctx, u[0], f.text, msg); !errors.Is(err, errNotAsker) {
		t.Fatalf("somebody else went ahead: %v", err)
	}
	if err := f.service().GoAhead(ctx, f.asker, f.text, msg); err != nil {
		t.Fatal(err)
	}
	if c := f.card(msg); c.Needed != 2 || len(c.In) != 2 || c.State != "open" {
		t.Fatalf("after going ahead: %+v", c)
	}
	// Somebody drops out: one is missing again, and the asker can go ahead once more.
	f.say(u[1], msg, false)
	if c := f.card(msg); c.Needed != 2 || len(c.In) != 1 {
		t.Fatalf("after somebody dropped out: %+v", c)
	}
	if err := f.service().GoAhead(ctx, f.asker, f.text, msg); err != nil {
		t.Fatal(err)
	}
	if c := f.card(msg); c.Needed != 1 {
		t.Fatalf("after going ahead again: %+v", c)
	}
}

func TestGoingAheadNeverAsksForMore(t *testing.T) {
	f := newFixture(t)
	msg := f.ask(f.asker, f.text, 1)
	for _, u := range f.members(3) {
		f.say(u, msg, true)
	}
	if err := f.service().GoAhead(context.Background(), f.asker, f.text, msg); err != nil {
		t.Fatal(err)
	}
	if c := f.card(msg); c.Needed != 1 || len(c.In) != 3 {
		t.Fatalf("%+v", c)
	}
}

func TestNobodyGoesAheadAlone(t *testing.T) {
	f := newFixture(t)
	anna, _, names := f.cast()
	msg := f.askFor(f.asker, 3*time.Hour, 2)
	s := f.service()
	if err := s.GoAhead(context.Background(), f.asker, f.text, msg); !errors.Is(err, errNobodyIn) {
		t.Fatalf("went ahead with nobody in: %v", err)
	}
	s.Wait()
	f.expect("nobody", f.told(names), "")
	if c := f.card(msg); c.Needed != 2 {
		t.Fatalf("the refused try changed the card: %+v", c)
	}
	// Whoever says yes later is still told when the asker goes ahead then.
	f.say(anna, msg, true)
	f.must(s.GoAhead(context.Background(), f.asker, f.text, msg))
	s.Wait()
	f.expect("with anna", f.told(names), "ready anna")
}

func TestOnlyTheAskerCallsOffAndThenNobodyAnswers(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	msg := f.ask(f.asker, f.text, 2)
	member := f.members(1)[0]
	if err := f.service().CallOff(ctx, member, f.text, msg); !errors.Is(err, errNotAsker) {
		t.Fatalf("somebody else called it off: %v", err)
	}
	// Also a member in a timeout can say that nothing comes of it, but not go ahead.
	f.exec(`UPDATE users SET timeout_until = NOW() + INTERVAL '1 hour' WHERE id = $1`, f.asker.ID)
	if err := f.service().GoAhead(ctx, f.asker, f.text, msg); err == nil {
		t.Fatal("went ahead in a timeout")
	}
	if err := f.service().CallOff(ctx, f.asker, f.text, msg); err != nil {
		t.Fatal(err)
	}
	if c := f.card(msg); c.State != "called_off" {
		t.Fatalf("%+v", c)
	}
	if _, err := f.service().Answer(ctx, member, f.text, msg, true); !errors.Is(err, errOver) {
		t.Errorf("answered: %v", err)
	}
	if err := f.service().CallOff(ctx, f.asker, f.text, msg); !errors.Is(err, errOver) {
		t.Errorf("called off twice: %v", err)
	}
}

// What a round says of itself follows the clock alone: these states hold also
// while no tick runs.
func TestTheStateOfARoundFollowsTheClock(t *testing.T) {
	for name, c := range map[string]struct {
		change string
		state  string
		takes  bool
	}{
		"planned, before the start":            {`SELECT 1`, "open", true},
		"planned, too few at the start":        {`UPDATE rounds SET created_at = NOW() - INTERVAL '1 hour', start_time = NOW()`, "too_few", false},
		"planned, enough, after the start":     {`UPDATE rounds SET created_at = NOW() - INTERVAL '3 hours', start_time = NOW() - INTERVAL '119 minutes', ready_at = NOW() - INTERVAL '3 hours'`, "open", true},
		"planned, enough, two hours later":     {`UPDATE rounds SET created_at = NOW() - INTERVAL '3 hours', start_time = NOW() - INTERVAL '2 hours', ready_at = NOW() - INTERVAL '3 hours'`, "over", false},
		"now, too few, 119 minutes later":      {`UPDATE rounds SET created_at = NOW() - INTERVAL '119 minutes', start_time = NOW() - INTERVAL '119 minutes'`, "open", true},
		"now, too few, two hours later":        {`UPDATE rounds SET created_at = NOW() - INTERVAL '2 hours', start_time = NOW() - INTERVAL '2 hours'`, "too_few", false},
		"in 15 minutes counts as now":          {`UPDATE rounds SET created_at = NOW() - INTERVAL '20 minutes', start_time = NOW() - INTERVAL '5 minutes'`, "open", true},
		"in 16 minutes is planned":             {`UPDATE rounds SET created_at = NOW() - INTERVAL '20 minutes', start_time = NOW() - INTERVAL '4 minutes'`, "too_few", false},
		"called off although there are enough": {`UPDATE rounds SET ready_at = NOW(), off_at = NOW()`, "called_off", false},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			msg := f.ask(f.asker, f.text, 2)
			f.exec(c.change)
			card := f.card(msg)
			if card.State != c.state {
				t.Errorf("state %q, want %q", card.State, c.state)
			}
			_, err := f.service().Answer(context.Background(), f.members(1)[0], f.text, msg, true)
			if (err == nil) != c.takes || (err != nil && !errors.Is(err, errOver)) {
				t.Errorf("answer: %v", err)
			}
			if open := f.count(`SELECT COUNT(*) FROM rounds WHERE clock_timestamp() < $1`, card.ClosesAt) == 1; open != c.takes && c.state != "called_off" {
				t.Errorf("closes at %v, takes answers: %t", card.ClosesAt, c.takes)
			}
		})
	}
}
