//go:build integration

package round

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/perm/permtest"
	"github.com/mnema-xyz/talk/v4/internal/push"
)

// askFor asks a round in the text channel that starts in the given time.
func (f *fixture) askFor(user *auth.User, in time.Duration, needed int) uuid.UUID {
	f.t.Helper()
	msg, err := f.service().Create(context.Background(), user, f.text, Input{Text: "Among Us?", Start: time.Now().Add(in), Needed: needed, TalkID: &f.talk})
	if err != nil {
		f.t.Fatal(err)
	}
	return msg.ID
}

// pass lets time go by: the clock is the database's, so every moment noted in
// the rounds moves back.
func (f *fixture) pass(d time.Duration) {
	f.t.Helper()
	f.exec(`UPDATE rounds SET created_at = created_at - $1::interval, start_time = start_time - $1::interval, off_at = off_at - $1::interval,
		ready_at = ready_at - $1::interval, reminded_at = reminded_at - $1::interval, ended_at = ended_at - $1::interval`, d)
}

// tick is a tick of a server that was just started, twice: whatever it does is
// not done again. It returns the pushes, as "kind to whom".
func (f *fixture) tick(names map[uuid.UUID]string) string {
	f.t.Helper()
	for range 2 {
		s := f.service()
		if err := s.Tick(context.Background()); err != nil {
			f.t.Fatal(err)
		}
		s.Wait()
	}
	return f.told(names)
}

// told is what went out since the last look.
func (f *fixture) told(names map[uuid.UUID]string) string {
	var out []string
	for _, p := range f.phone.take() {
		out = append(out, string(p.round.Kind)+" "+names[p.to])
	}
	slices.Sort(out)
	return strings.Join(out, ", ")
}

func (f *fixture) expect(what, got, want string) {
	f.t.Helper()
	if got != want {
		f.t.Fatalf("%s: told %q, want %q", what, got, want)
	}
}

func (f *fixture) must(err error) {
	f.t.Helper()
	if err != nil {
		f.t.Fatal(err)
	}
}

// cast is anna and ben, and what the tests call everybody.
func (f *fixture) cast() (anna, ben *auth.User, names map[uuid.UUID]string) {
	u := f.members(2)
	return u[0], u[1], map[uuid.UUID]string{f.asker.ID: "asker", u[0].ID: "anna", u[1].ID: "ben"}
}

// whoIsIn is the one member who said yes.
func (f *fixture) whoIsIn() (id uuid.UUID) {
	f.t.Helper()
	f.must(f.p.QueryRow(context.Background(), `SELECT user_id FROM round_answers`).Scan(&id))
	return id
}

func (f *fixture) notices(user *auth.User, kind string) int {
	f.t.Helper()
	return f.count(`SELECT COUNT(*) FROM system_notices WHERE user_id = $1 AND kind = $2`, user.ID, kind)
}

func TestAPlannedRoundTellsThreeTimesAtMost(t *testing.T) {
	f := newFixture(t)
	anna, ben, names := f.cast()
	msg := f.askFor(f.asker, 3*time.Hour, 2)
	f.say(anna, msg, true)
	f.expect("one of two is in", f.tick(names), "")
	f.say(ben, msg, true)
	f.expect("enough", f.told(names), "ready anna, ready asker, ready ben")
	if f.notices(anna, "round_ready") != 1 || f.notices(ben, "round_ready") != 1 || f.notices(f.asker, "round_ready") != 1 {
		t.Error("the notices of a round with enough people")
	}
	f.pass(2*time.Hour + 44*time.Minute)
	f.expect("16 minutes before", f.tick(names), "")
	f.pass(time.Minute + time.Second)
	f.expect("15 minutes before", f.tick(names), "soon anna, soon ben")
	f.pass(15 * time.Minute)
	f.expect("the start", f.tick(names), "")
	if c := f.card(msg); c.State != "open" {
		t.Errorf("after the start: %+v", c)
	}
	f.pass(2 * time.Hour)
	f.expect("two hours later", f.tick(names), "")
	if c := f.card(msg); c.State != "over" {
		t.Errorf("two hours after the start: %+v", c)
	}
	if n := f.count(`SELECT COUNT(*) FROM system_notices`); n != 3 {
		t.Errorf("%d notices", n)
	}
}

func TestEnoughInTheLastQuarterOfAnHourIsTheReminder(t *testing.T) {
	f := newFixture(t)
	anna, _, names := f.cast()
	msg := f.askFor(f.asker, time.Hour, 1)
	f.pass(50 * time.Minute)
	f.say(anna, msg, true)
	f.expect("enough", f.told(names), "ready anna, ready asker")
	f.expect("ten minutes before", f.tick(names), "")
}

func TestTheAskerIsAskedWhetherToGoAheadWithTooFew(t *testing.T) {
	f := newFixture(t)
	anna, ben, names := f.cast()
	msg := f.askFor(f.asker, time.Hour, 3)
	f.say(anna, msg, true)
	f.say(ben, msg, true)
	f.pass(46 * time.Minute)
	s := f.service()
	f.must(s.Tick(context.Background()))
	s.Wait()
	sent := f.phone.take()
	if len(sent) != 1 || sent[0].to != f.asker.ID || sent[0].round.Kind != push.RoundMissing || sent[0].round.Missing != 1 || sent[0].round.In != 2 {
		t.Fatalf("the reminder: %+v", sent)
	}
	s = f.service()
	f.must(s.GoAhead(context.Background(), f.asker, f.text, msg))
	s.Wait()
	// Not the asker: they did it themselves.
	f.expect("going ahead", f.told(names), "ready anna, ready ben")
	if f.notices(anna, "round_ready") != 1 || f.notices(f.asker, "round_ready") != 0 {
		t.Error("the notices of going ahead")
	}
	f.must(f.service().GoAhead(context.Background(), f.asker, f.text, msg))
	f.pass(15 * time.Minute)
	f.expect("the start", f.tick(names), "")
}

func TestSomebodyDropsOutAfterThereWereEnough(t *testing.T) {
	f := newFixture(t)
	anna, ben, names := f.cast()
	msg := f.askFor(f.asker, 3*time.Hour, 2)
	f.say(anna, msg, true)
	f.say(ben, msg, true)
	f.told(names)
	f.say(ben, msg, false)
	f.expect("ben drops out", f.tick(names), "")
	f.say(ben, msg, true)
	f.expect("ben is in again", f.tick(names), "")
	f.say(ben, msg, false)
	f.pass(2*time.Hour + 50*time.Minute)
	f.expect("the reminder", f.tick(names), "missing asker")
	// It was announced, so it does not end for want of people.
	f.pass(20 * time.Minute)
	f.expect("the start", f.tick(names), "")
}

func TestTooFewAtTheStart(t *testing.T) {
	f := newFixture(t)
	anna, ben, names := f.cast()
	msg := f.askFor(f.asker, time.Hour, 3)
	f.say(anna, msg, true)
	f.say(ben, msg, true)
	f.pass(46 * time.Minute)
	f.expect("the reminder", f.tick(names), "missing asker")
	f.pass(15 * time.Minute)
	f.seen.Take()
	f.expect("the start", f.tick(names), "too_few anna, too_few asker, too_few ben")
	if f.notices(anna, "round_off") != 1 || f.notices(f.asker, "round_off") != 1 {
		t.Error("the notices of a round with too few people")
	}
	cards, changed := 0, 0
	for _, e := range f.seen.Take() {
		switch p := e.Payload.(type) {
		case Update:
			cards++
			if p.MessageID != msg || p.Round.State != "too_few" || e.ChannelID != f.text {
				t.Errorf("the card: %+v", e)
			}
		default:
			if e.Type == events.SystemNoticesChanged && len(e.Recipients) == 3 {
				changed++
			}
		}
	}
	if cards != 1 || changed != 1 {
		t.Errorf("%d cards, %d times told of the notice", cards, changed)
	}
}

// A round for the next 15 minutes would be over before anybody saw it if it
// ended at its start.
func TestARoundForNow(t *testing.T) {
	for name, in := range map[string]time.Duration{"now": 0, "in a quarter of an hour": 15 * time.Minute} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			anna, ben, names := f.cast()
			few := f.askFor(f.asker, in, 2)
			enough := f.askFor(f.asker, in, 1)
			f.say(anna, few, true)
			f.expect("no reminder", f.tick(names), "")
			f.pass(in + time.Hour + 55*time.Minute)
			f.expect("before the two hours are over", f.tick(names), "")
			f.say(ben, enough, true)
			f.expect("somebody comes late", f.tick(names), "ready asker, ready ben")
			f.pass(10 * time.Minute)
			// Two hours after the start is too late for a push; the notice stays.
			f.expect("after them", f.tick(names), "")
			if f.notices(anna, "round_off") != 1 || f.notices(f.asker, "round_off") != 1 || f.notices(ben, "round_off") != 0 {
				t.Error("the notices of a round for now with too few people")
			}
			if a, b := f.card(few), f.card(enough); a.State != "too_few" || b.State != "over" {
				t.Errorf("%q and %q", a.State, b.State)
			}
		})
	}
}

func TestTheServerWasAway(t *testing.T) {
	for name, c := range map[string]struct {
		needed int
		away   time.Duration
		want   string
	}{
		"over the reminder, enough":           {1, 3*time.Hour + 110*time.Minute, "soon anna"},
		"over the reminder and two hours":     {1, 5*time.Hour + time.Minute, ""},
		"over the reminder, too few":          {2, 2*time.Hour + 55*time.Minute, "missing asker"},
		"over the start, too few":             {2, 3*time.Hour + time.Minute, "too_few anna, too_few asker"},
		"nearly two hours over the start":     {2, 4*time.Hour + 59*time.Minute, "too_few anna, too_few asker"},
		"two hours over the start":            {2, 5*time.Hour + time.Minute, ""},
		"over everything, too few, for a day": {2, 24 * time.Hour, ""},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			anna, _, names := f.cast()
			msg := f.askFor(f.asker, 3*time.Hour, c.needed)
			f.say(anna, msg, true)
			f.told(names)
			f.pass(c.away)
			f.expect("back again", f.tick(names), c.want)
			// Too late for a push is not too late for the notice.
			ended := map[bool]int{true: 1, false: 0}[c.needed == 2 && c.away > 3*time.Hour]
			if a, b := f.notices(anna, "round_off"), f.notices(f.asker, "round_off"); a != ended || b != ended {
				t.Errorf("%d and %d notices, want %d each", a, b, ended)
			}
		})
	}
}

func TestCallingOffTellsWhoIsIn(t *testing.T) {
	callOff := func(f *fixture, msg uuid.UUID) {
		s := f.service()
		f.must(s.CallOff(context.Background(), f.asker, f.text, msg))
		s.Wait()
	}
	remove := func(f *fixture, msg uuid.UUID) { f.exec(`DELETE FROM messages WHERE id = $1`, msg) }
	for name, c := range map[string]struct {
		start  time.Duration
		needed int
		pass   time.Duration
		off    func(*fixture, uuid.UUID)
		want   string
	}{
		"by the asker":                             {time.Hour, 1, 0, callOff, "called_off anna"},
		"by the asker, too few":                    {time.Hour, 2, 0, callOff, "called_off anna"},
		"after the start, when they know":          {time.Hour, 1, 61 * time.Minute, callOff, ""},
		"asked for now, an hour later":             {0, 1, time.Hour, callOff, "called_off anna"},
		"the message is deleted":                   {time.Hour, 1, 0, remove, "called_off anna"},
		"the message is deleted after the start":   {time.Hour, 1, 61 * time.Minute, remove, ""},
		"the message is deleted, too few, at once": {time.Hour, 2, 61 * time.Minute, remove, "called_off anna"},
		"the channel is deleted":                   {time.Hour, 1, 0, func(f *fixture, _ uuid.UUID) { f.exec(`DELETE FROM channels WHERE id = $1`, f.text) }, "called_off anna"},
		"the asker is erased":                      {time.Hour, 1, 0, func(f *fixture, _ uuid.UUID) { f.must(f.erase(context.Background(), f.asker.ID)) }, ""},
		"anna is erased":                           {time.Hour, 2, 61 * time.Minute, func(f *fixture, _ uuid.UUID) { f.must(f.erase(context.Background(), f.whoIsIn())) }, "too_few asker"},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			anna, _, names := f.cast()
			msg := f.askFor(f.asker, c.start, c.needed)
			f.say(anna, msg, true)
			f.told(names)
			f.exec(`DELETE FROM system_notices`)
			f.exec(`UPDATE rounds SET reminded_at = clock_timestamp()`)
			f.pass(c.pass)
			c.off(f, msg)
			f.expect("called off", f.tick(names), c.want)
			if got := f.count(`SELECT COUNT(*) FROM system_notices WHERE kind = 'round_off'`); (got == 1) != (c.want != "") {
				t.Errorf("%d notices", got)
			}
		})
	}
}

// A round without a message stays for a week, and the notices about it: who
// was away for the weekend still reads that nothing came of it.
func TestADeletedRoundIsKeptForAWeek(t *testing.T) {
	f := newFixture(t)
	anna, _, names := f.cast()
	gone, stays := f.askFor(f.asker, time.Hour, 2), f.askFor(f.asker, time.Hour, 2)
	f.say(anna, gone, true)
	f.exec(`DELETE FROM messages WHERE id = $1`, gone)
	f.expect("the message is deleted", f.tick(names), "called_off anna")
	f.pass(7*24*time.Hour - time.Hour)
	f.tick(names)
	if f.count(`SELECT COUNT(*) FROM rounds`) != 2 || f.notices(anna, "round_off") != 1 {
		t.Fatal("the round or its notice is gone within the week")
	}
	f.pass(2 * time.Hour)
	f.tick(names)
	if f.count(`SELECT COUNT(*) FROM rounds WHERE message_id = $1`, stays) != 1 || f.count(`SELECT COUNT(*) FROM rounds`) != 1 {
		t.Fatal("after a week only the round with a message stays")
	}
	f.pass(14 * 24 * time.Hour)
	f.tick(names)
	if f.count(`SELECT COUNT(*) FROM rounds WHERE message_id = $1`, stays) != 1 {
		t.Fatal("a round that ended long ago lost its card")
	}
}

func TestWhoIsNotTold(t *testing.T) {
	f := newFixture(t)
	staff := uuid.New()
	f.exec(`INSERT INTO roles (id, name, position) VALUES ($1, 'Staff', 1)`, staff)
	u := f.members(6)
	fine, blocks, blocked, disabled, demoted, outside := u[0], u[1], u[2], u[3], u[4], u[5]
	names := map[uuid.UUID]string{f.asker.ID: "asker", fine.ID: "fine", blocks.ID: "blocks", blocked.ID: "blocked", disabled.ID: "disabled", demoted.ID: "demoted", outside.ID: "outside"}
	msg := f.askFor(f.asker, time.Hour, 10)
	for _, m := range u {
		f.say(m, msg, true)
	}
	f.exec(`INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2), ($2, $3)`, blocks.ID, f.asker.ID, blocked.ID)
	f.exec(`UPDATE users SET disabled_at = NOW() WHERE id = $1`, disabled.ID)
	f.exec(`INSERT INTO permission_overwrites (channel_id, user_id, deny) VALUES ($1, $2, $3)`, f.text, demoted.ID, int64(perm.ViewChannel))
	// The Talk is hidden from one of them: they are told without its name.
	f.exec(`INSERT INTO permission_overwrites (channel_id, user_id, deny) VALUES ($1, $2, $3)`, f.talk, outside.ID, int64(perm.ViewChannel))
	s := f.service()
	f.must(s.GoAhead(context.Background(), f.asker, f.text, msg))
	s.Wait()
	sent := f.phone.take()
	for _, p := range sent {
		if want := map[bool]string{true: "", false: "lounge"}[p.to == outside.ID]; p.round.Talk != want || p.round.Question != "Among Us?" {
			t.Errorf("%s is told of %q, %q", names[p.to], p.round.Talk, p.round.Question)
		}
	}
	f.phone.sent = sent
	f.expect("going ahead", f.told(names), "ready fine, ready outside")
	if n := f.count(`SELECT COUNT(*) FROM system_notices`); n != 2 {
		t.Errorf("%d notices", n)
	}
}

// waiting blocks until n statements wait for a lock.
func (f *fixture) waiting(n int) {
	f.t.Helper()
	for end := time.Now().Add(20 * time.Second); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		if f.count(`SELECT COUNT(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`) >= n {
			return
		}
	}
	f.t.Fatalf("%d statements never waited for a lock", n)
}

// Two servers find the same round due. Both get as far as its row, which a
// third transaction holds, before either can claim it.
func TestTwoServersAtOnceTellOnce(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	anna, ben, names := f.cast()
	msg := f.askFor(f.asker, time.Hour, 3)
	f.say(anna, msg, true)
	f.say(ben, msg, true)
	f.pass(2 * time.Hour)
	tx, err := f.p.Begin(ctx)
	f.must(err)
	defer func() { _ = tx.Rollback(ctx) }()
	_, err = tx.Exec(ctx, `SELECT 1 FROM rounds FOR UPDATE`)
	f.must(err)
	for _, err := range together(3, func(i int) error {
		if i == 2 {
			f.waiting(2)
			return tx.Commit(ctx)
		}
		s := f.service()
		defer s.Wait()
		return s.Tick(ctx)
	}) {
		f.must(err)
	}
	f.expect("two servers", f.told(names), "too_few anna, too_few asker, too_few ben")
}

func TestFiftyYesesAtOnceTellEachOfThemOnce(t *testing.T) {
	f := newFixture(t)
	msg := f.askFor(f.asker, 3*time.Hour, 50)
	users := f.members(50)
	for _, err := range together(len(users), func(i int) error {
		s := f.service()
		defer s.Wait()
		_, err := s.Answer(context.Background(), users[i], f.text, msg, true)
		return err
	}) {
		f.must(err)
	}
	seen := map[uuid.UUID]int{}
	for _, p := range f.phone.take() {
		seen[p.to]++
	}
	if len(seen) != 51 || seen[f.asker.ID] != 1 || slices.ContainsFunc(users, func(u *auth.User) bool { return seen[u.ID] != 1 }) {
		t.Fatalf("told %d people: %v", len(seen), seen)
	}
	if n := f.count(`SELECT COUNT(*) FROM system_notices WHERE kind = 'round_ready'`); n != 51 {
		t.Fatalf("%d notices", n)
	}
}

// refuse makes the database refuse what the trigger is on, until the returned
// function takes it away.
func (f *fixture) refuse(trigger, table string) (allow func()) {
	f.exec(`CREATE OR REPLACE FUNCTION refuse_in_test() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'refused in a test'; END; $$ LANGUAGE plpgsql`)
	f.exec(`CREATE TRIGGER refuse_in_test ` + trigger + ` EXECUTE FUNCTION refuse_in_test()`)
	f.t.Cleanup(func() { f.exec(`DROP FUNCTION IF EXISTS refuse_in_test CASCADE`) })
	return func() { f.exec(`DROP TRIGGER refuse_in_test ON ` + table) }
}

func TestARoundThatFailsHoldsUpNoOtherAndStaysDue(t *testing.T) {
	f := newFixture(t)
	anna, ben, names := f.cast()
	broken, fine := f.askFor(f.asker, time.Hour, 2), f.askFor(f.asker, 2*time.Hour, 2)
	f.say(anna, broken, true)
	f.say(ben, fine, true)
	f.pass(150 * time.Minute)
	allow := f.refuse(`BEFORE INSERT ON system_notices FOR EACH ROW WHEN (NEW.user_id = '`+anna.ID.String()+`')`, "system_notices")
	s := f.service()
	if err := s.Tick(context.Background()); err == nil {
		t.Error("the tick did not say that a round failed")
	}
	s.Wait()
	f.expect("the other round", f.told(names), "too_few asker, too_few ben")
	allow()
	f.expect("the broken one, later", f.tick(names), "too_few anna, too_few asker")
	stopped, stop := context.WithCancel(context.Background())
	stop()
	if err := f.service().Tick(stopped); err == nil {
		t.Error("a tick without a database went well")
	}
}

func TestAYesThatCannotBeAnnouncedIsNotStored(t *testing.T) {
	f := newFixture(t)
	anna, _, names := f.cast()
	msg := f.askFor(f.asker, time.Hour, 1)
	allow := f.refuse(`BEFORE UPDATE OF ready_at ON rounds FOR EACH ROW`, "rounds")
	s := f.service()
	if _, err := s.Answer(context.Background(), anna, f.text, msg, true); err == nil {
		t.Fatal("the answer went well")
	}
	s.Wait()
	f.expect("nobody", f.told(names), "")
	if c := f.card(msg); len(c.In) != 0 {
		t.Fatalf("stored all the same: %+v", c)
	}
	allow()
	f.say(anna, msg, true)
	f.expect("once more", f.told(names), "ready anna, ready asker")
}

func TestWithoutThePermissionsNobodyIsToldAndItStaysDue(t *testing.T) {
	f := newFixture(t)
	anna, _, names := f.cast()
	msg := f.askFor(f.asker, time.Hour, 2)
	f.say(anna, msg, true)
	f.pass(2 * time.Hour)
	blind := NewService(&Service{DB: f.p, Perms: permtest.Unloadable(), Events: f.seen, Push: f.phone})
	if err := blind.Tick(context.Background()); err == nil {
		t.Fatal("a tick without permissions went well")
	}
	blind.Wait()
	f.expect("without permissions", f.told(names), "")
	f.expect("with them", f.tick(names), "too_few anna, too_few asker")
}

// The tick has read who is in when the erasure of one of them commits.
func TestErasingAMemberWhileTheyAreTold(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	anna, ben, names := f.cast()
	msg := f.askFor(f.asker, time.Hour, 3)
	f.say(anna, msg, true)
	f.say(ben, msg, true)
	f.pass(2 * time.Hour)
	tx, err := f.p.Begin(ctx)
	f.must(err)
	defer func() { _ = tx.Rollback(ctx) }()
	f.must(eraseIn(ctx, tx, anna.ID))
	for _, err := range together(2, func(i int) error {
		if i == 1 {
			f.waiting(1)
			return tx.Commit(ctx)
		}
		s := f.service()
		defer s.Wait()
		return s.Tick(ctx)
	}) {
		f.must(err)
	}
	if f.notices(ben, "round_off") != 1 || f.notices(anna, "round_off") != 0 {
		t.Errorf("told %q, and the notices are wrong", f.told(names))
	}
}

// An erasure holds the asker's account and then deletes their rounds; telling
// the asker needs both, too. Neither may end up waiting for the other.
func TestErasingTheAskerWhileTheyWouldBeTold(t *testing.T) {
	for name, tell := range map[string]func(*fixture, *Service, *auth.User, uuid.UUID) error{
		"at the end": func(_ *fixture, s *Service, _ *auth.User, _ uuid.UUID) error { return s.Tick(context.Background()) },
		"enough are in": func(f *fixture, s *Service, u *auth.User, msg uuid.UUID) error {
			_, err := s.Answer(context.Background(), u, f.text, msg, true)
			if errors.Is(err, errNotFound) { // the round went with the asker
				return nil
			}
			return err
		},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			ctx := context.Background()
			anna, ben, names := f.cast()
			msg := f.askFor(f.asker, time.Hour, 2)
			f.say(anna, msg, true)
			if name == "at the end" {
				f.pass(90 * time.Minute)
			}
			tx, err := f.p.Begin(ctx)
			f.must(err)
			defer func() { _ = tx.Rollback(ctx) }()
			_, err = tx.Exec(ctx, `SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, f.asker.ID)
			f.must(err)
			for _, err := range together(2, func(i int) error {
				if i == 1 {
					f.waiting(1)
					if err := eraseIn(ctx, tx, f.asker.ID); err != nil {
						return err
					}
					return tx.Commit(ctx)
				}
				s := f.service()
				defer s.Wait()
				return tell(f, s, ben, msg)
			}) {
				f.must(err)
			}
			f.expect("the round is gone silently", f.told(names), "")
		})
	}
}
