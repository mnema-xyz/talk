//go:build integration

package guest

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/testutil/racetest"
)

// asking makes a link that asks, with room for n guests.
func (w *world) asking(ch uuid.UUID, n int) *Link {
	w.t.Helper()
	return w.make(w.owner, MakeRequest{ChannelID: ch, MaxGuests: &n, Ask: true})
}

// knock asks to come in from an address and returns the handle.
func (w *world) knock(l *Link, name, address string) (string, error) {
	_, asks, err := w.api.enter(context.Background(), entryAt(l, name, address))
	if !errors.Is(err, errAsk) {
		return "", err
	}
	return w.api.ask(context.Background(), entryAt(l, name, address), *asks)
}

func (w *world) knocks(l *Link, name, address string) string {
	w.t.Helper()
	handle, err := w.knock(l, name, address)
	if err != nil {
		w.t.Fatalf("%s from %s asks: %v", name, address, err)
	}
	return handle
}

func (w *world) poll(handle string) (uuid.UUID, string) {
	w.t.Helper()
	id, _, state, err := w.api.look(context.Background(), sha256.Sum256([]byte(handle)))
	if err != nil {
		w.t.Fatal(err)
	}
	return id, state
}

func (w *world) wantState(what, handle, want string) {
	w.t.Helper()
	if _, got := w.poll(handle); got != want {
		w.t.Fatalf("%s: the page is told %q, want %q", what, got, want)
	}
}

// question returns the one question a member has open.
func (w *world) question(sub perm.Subject) wire.GuestRequest {
	w.t.Helper()
	open := w.screens.of(sub)
	if len(open) != 1 {
		w.t.Fatalf("%d questions are open, want 1", len(open))
	}
	return open[0]
}

func (w *world) says(sub perm.Subject, allow bool) error {
	w.t.Helper()
	return w.api.answer(as(sub), sub, w.question(sub).ID, allow)
}

// clock sets the time of the waiting place.
func (w *world) clock() (pass func(time.Duration)) {
	now := time.Now()
	w.api.waiting.now = func() time.Time { return now }
	return func(d time.Duration) { now = now.Add(d) }
}

func TestAYesTakesThePlaceAndTheNextTurnStartsTheVisit(t *testing.T) {
	w := newWorld(t)
	l := w.asking(w.talk, 1)
	handle := w.knocks(l, "Max", "a")
	q := w.question(w.member)
	if q != (wire.GuestRequest{ID: q.ID, Name: "Max", Scope: "talk", ChannelID: w.talk}) || q.ID.String() == handle {
		t.Fatalf("the question is %+v", q)
	}
	w.wantState("nobody answered yet", handle, waitOpen)
	if n := w.count(`SELECT COUNT(*) FROM users WHERE is_guest`); n != 0 {
		t.Fatal("somebody is stored before the yes")
	}
	if err := w.says(w.member, true); err != nil {
		t.Fatal(err)
	}
	if len(w.screens.of(w.member)) != 0 {
		t.Error("the question is still on the screen")
	}
	w.want("a second answer", w.api.answer(as(w.member), w.member, q.ID, false), 404)
	if n := w.count(insideSQL); n != 1 {
		t.Fatalf("%d places are taken after the yes", n)
	}
	answered := w.id(`SELECT user_id FROM guests`)
	id, _ := w.poll(handle)
	if id != answered || w.nameOf(id) != "Max" {
		t.Fatalf("let in as %v %q", id, w.nameOf(id))
	}
	between := time.Now()
	v, err := w.api.begin(context.Background(), id, true)
	if err != nil || v.Visit.Since.Before(between.Add(-time.Second)) || v.Visit.Link.ID != l.ID {
		t.Fatalf("the visit: %+v, %v", v, err)
	}
	if again, _ := w.poll(handle); again != id {
		t.Error("a page that lost the answer does not get it again")
	}
}

// The members are told once that somebody came, when the page is there.
func TestALetInGuestArrivesOnce(t *testing.T) {
	w := newWorld(t)
	handle := w.knocks(w.asking(w.chat, 2), "Max", "a")
	if err := w.says(w.owner, true); err != nil {
		t.Fatal(err)
	}
	for turn := range 3 {
		if n := len(w.events.Snapshot()); n != min(turn, 1) {
			t.Fatalf("before turn %d: %d arrivals were told", turn, n)
		}
		id, first, _, err := w.api.look(context.Background(), sha256.Sum256([]byte(handle)))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.api.begin(context.Background(), id, first); err != nil {
			t.Fatal(err)
		}
	}
}

// What is written between the yes and the page coming is not the guest's.
func TestAVisitCountsFromTheMomentThePageComes(t *testing.T) {
	w := newWorld(t)
	handle := w.knocks(w.asking(w.chat, 2), "Max", "a")
	if err := w.says(w.owner, true); err != nil {
		t.Fatal(err)
	}
	var written time.Time
	if err := w.p.QueryRow(context.Background(), `SELECT clock_timestamp()`).Scan(&written); err != nil {
		t.Fatal(err)
	}
	id, _ := w.poll(handle)
	v, err := w.api.begin(context.Background(), id, true)
	if err != nil || !v.Visit.Since.After(written) {
		t.Fatalf("the visit counts from %v, written at %v (%v)", v.Visit.Since, written, err)
	}
}

// A no, nobody there and an unknown handle are one answer, and an empty Talk
// says nothing at the door either.
func TestWhoWaitsDoesNotLearnWhetherAnybodyIsThere(t *testing.T) {
	w := newWorld(t)
	pass := w.clock()
	w.rooms.in[w.talk] = nil
	l := w.asking(w.talk, 5)
	alone := w.knocks(l, "Max", "a")
	w.wantState("nobody is in the Talk", alone, waitOpen)
	if len(w.screens.of(w.owner)) != 0 {
		t.Error("somebody outside the Talk has the question")
	}
	w.rooms.in[w.talk] = []uuid.UUID{w.member.ID}
	refused := w.knocks(l, "Mia", "b")
	w.wantState("not answered", refused, waitOpen)
	if err := w.says(w.member, false); err != nil {
		t.Fatal(err)
	}
	w.wantState("refused", refused, waitNoAnswer)
	w.wantState("unknown", "x", waitNoAnswer)
	for range 5 {
		pass(25 * time.Second)
		if _, state := w.poll(alone); state == waitNoAnswer {
			return
		}
	}
	t.Error("the question outlives two minutes")
}

func TestOnlyWhoCouldShareThePlaceIsAsked(t *testing.T) {
	w := newWorld(t)
	bea := perm.Subject{ID: w.user("bea", "user")}
	l := w.asking(w.talk, 5)
	inside := w.comeIn(l.ID)
	w.rooms.in[w.talk] = []uuid.UUID{w.member.ID, inside}
	w.screens.online = []uuid.UUID{w.owner.ID, w.member.ID, bea.ID, inside}
	pass := w.clock()
	handle := w.knocks(l, "Max", "a")
	q := w.question(w.member)
	for who, sub := range map[string]perm.Subject{"online, not in the Talk": bea, "a guest": {ID: inside}} {
		if len(w.screens.of(sub)) != 0 {
			t.Errorf("%s has the question", who)
		}
		w.want(who, w.api.answer(as(sub), sub, q.ID, true), 404)
		w.want(who+" says no", w.api.answer(as(sub), sub, q.ID, false), 404)
	}
	// Who comes into the Talk gets it, who leaves loses it.
	w.rooms.in[w.talk] = []uuid.UUID{bea.ID}
	pass(tellAgain)
	w.wantState("asked again", handle, waitOpen)
	if w.question(bea).ID != q.ID || len(w.screens.of(w.member)) != 0 {
		t.Error("the question did not move with the people in the Talk")
	}
	w.want("somebody who left", w.api.answer(as(w.member), w.member, q.ID, true), 404)

	// Without the right nobody is asked, in a chat too.
	w.exec(`UPDATE instance_settings SET guest_links_who = 'manage_invites'`)
	w.api.Perms.Invalidate()
	w.knocks(w.asking(w.chat, 5), "Mia", "b")
	if n := len(w.screens.of(w.member)); n != 0 {
		t.Errorf("a member without the right has %d questions", n)
	}
	if w.question(w.owner).ChannelID != w.chat {
		t.Error("the Owner is not asked")
	}
}

func TestWaitingEndsWithOneState(t *testing.T) {
	for name, tc := range map[string]struct{ change, want string }{
		"link closed":        {`UPDATE guest_links SET closed_at = NOW()`, waitClosed},
		"run out":            {`UPDATE guest_links SET created_at = NOW() - INTERVAL '5 hours', expires_at = NOW() - INTERVAL '1 hour'`, waitClosed},
		"paused":             {`UPDATE instance_settings SET guest_pause_until = NOW() + INTERVAL '1 hour'`, waitClosed},
		"lockdown":           {`UPDATE instance_settings SET lockdown = TRUE`, waitClosed},
		"maker lost it":      {`UPDATE instance_settings SET guest_links_enabled = FALSE`, waitClosed},
		"channel gone":       {`DELETE FROM channels WHERE name = 'general'`, waitClosed},
		"no place left":      {`INSERT INTO guests (user_id, link_id) SELECT u.id, l.id FROM users u, guest_links l WHERE u.username = 'anna'`, waitFull},
		"nothing in the way": {`SELECT 1`, waitOpen},
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			handle := w.knocks(w.asking(w.chat, 1), "Max", "a")
			w.question(w.owner)
			w.exec(tc.change)
			w.api.Perms.Invalidate()
			w.wantState(name, handle, tc.want)
			w.wantState(name+", asked again", handle, tc.want)
			if open := len(w.screens.of(w.owner)); (open == 1) != (tc.want == waitOpen) {
				t.Errorf("%d questions are on the screen", open)
			}
		})
	}
}

// The members' screen may be behind: the yes asks the database.
func TestAYesAsksEverythingAgain(t *testing.T) {
	for name, tc := range map[string]struct {
		change string
		status int
		state  string
	}{
		"closed":             {`UPDATE guest_links SET closed_at = NOW()`, 404, waitClosed},
		"paused":             {`UPDATE instance_settings SET guest_pause_until = NOW() + INTERVAL '1 hour'`, 409, waitClosed},
		"maker banned":       {`UPDATE users SET banned_at = NOW() WHERE username = 'owner'`, 404, waitClosed},
		"new rules":          {`UPDATE instance_settings SET rules_text = 'x', rules_version = 9; UPDATE users SET rules_accepted_version = 9`, 409, waitClosed},
		"full":               {`INSERT INTO guests (user_id, link_id) SELECT u.id, l.id FROM users u, guest_links l WHERE u.username = 'bea'`, 409, waitFull},
		"too many came":      {`INSERT INTO guests (user_id, link_id, net_tag, ended_at) SELECT perm.id, l.id, NULL, NOW() FROM guest_links l, users perm WHERE perm.username LIKE 'x%'`, 429, waitFull},
		"member lost it":     {`UPDATE users SET banned_at = NOW() WHERE username = 'anna'`, 404, waitOpen},
		"member in time-out": {`UPDATE users SET timeout_until = NOW() + INTERVAL '1 hour' WHERE username = 'anna'`, 404, waitOpen},
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			w.user("bea", "user")
			w.exec(`INSERT INTO users (username, display_name, password_hash) SELECT 'x' || i, 'x', 'x' FROM generate_series(1, $1::int) i`, newPerLink)
			handle := w.knocks(w.asking(w.chat, 1), "Max", "a")
			w.exec(tc.change)
			w.want(name, w.says(w.member, true), tc.status)
			if n := w.count(`SELECT COUNT(*) FROM users WHERE is_guest`); n != 0 {
				t.Fatalf("%d guests are stored", n)
			}
			q, _ := w.api.waiting.poll(sha256.Sum256([]byte(handle)))
			if q.state != tc.state {
				t.Errorf("the question is %q, want %q", q.state, tc.state)
			}
			if open := len(w.screens.of(w.member)); (open == 1) != (tc.state == waitOpen) {
				t.Errorf("%d questions are on the screen", open)
			}
		})
	}
}

func TestNobodyFloodsTheMembersWithQuestions(t *testing.T) {
	w := newWorld(t)
	l, other := w.asking(w.chat, 10), w.asking(w.talk, 10)
	first := w.knocks(l, "Max", "a")
	_, err := w.knock(l, "Mia", "a")
	if err != nil {
		t.Errorf("a second person at one address: %v", err)
	}
	_, err = w.knock(l, "Ben", "a")
	w.want("a third question from one address", err, 429)
	_, err = w.knock(other, "Ben", "a")
	w.want("through another link", err, 429)
	w.knocks(l, "Max", "b")
	_, err = w.knock(l, "Max", "d")
	if !errors.Is(err, errFull) {
		t.Errorf("the fourth at one link: %v", err)
	}
	w.knocks(other, "Max", "d")

	for i := range 3 {
		w.exec(`UPDATE guest_links SET closed_at = NOW() WHERE id = $1`, l.ID)
		w.wantState("closed", first, waitClosed)
		w.exec(`UPDATE guest_links SET closed_at = NULL WHERE id = $1`, l.ID)
		if first, err = w.knock(l, "Max", "a"); err != nil {
			t.Fatalf("question %d of the address: %v", i+3, err)
		}
	}
	w.exec(`UPDATE guest_links SET closed_at = NOW() WHERE id = $1`, l.ID)
	w.wantState("closed", first, waitClosed)
	w.exec(`UPDATE guest_links SET closed_at = NULL WHERE id = $1`, l.ID)
	_, err = w.knock(l, "Max", "a")
	w.want("the sixth question of an address", err, 429)
}

// A no holds for ten minutes, for that address at that link. Nobody is asked
// again, and the page cannot tell it from no answer.
func TestANoIsRemembered(t *testing.T) {
	w := newWorld(t)
	pass := w.clock()
	l, other := w.asking(w.chat, 10), w.asking(w.chat, 10)
	w.knocks(l, "Max", "a")
	if err := w.says(w.owner, false); err != nil {
		t.Fatal(err)
	}
	pass(noKept - time.Second)
	w.api.forgetQuestions(context.Background())
	handle := w.knocks(l, "Moritz", "a")
	if n := len(w.screens.of(w.owner)); n != 0 || len(handle) != 32 {
		t.Errorf("%d questions reached the member, the handle is %q", n, handle)
	}
	w.wantState("asked again after a no", handle, waitNoAnswer)
	for name, ask := range map[string]func() string{
		"another address":  func() string { return w.knocks(l, "Mia", "b") },
		"another link":     func() string { return w.knocks(other, "Max", "a") },
		"ten minutes over": func() string { pass(time.Second); return w.knocks(l, "Max", "a") },
	} {
		w.wantState(name, ask(), waitOpen)
	}
	pass(noKept)
	w.api.forgetQuestions(context.Background())
	if n := len(w.api.waiting.refused); n != 0 {
		t.Errorf("%d are kept for ever", n)
	}
}

func TestALinkAsksTwentyTimesInTenMinutes(t *testing.T) {
	w := newWorld(t)
	l := w.asking(w.chat, 10)
	for i := range newPerLink {
		w.knocks(l, "Max", fmt.Sprint(i))
		if err := w.says(w.owner, false); err != nil {
			t.Fatal(err)
		}
	}
	_, err := w.knock(l, "Max", "z")
	w.want("the next question", err, 429)
}

func TestAPageThatIsGoneLosesItsQuestion(t *testing.T) {
	w := newWorld(t)
	pass := w.clock()
	l := w.asking(w.chat, 10)
	handle := w.knocks(l, "Max", "a")
	pass(pageLost - time.Second)
	w.wantState("in time", handle, waitOpen)
	pass(pageLost)
	q := w.question(w.owner)
	w.want("a yes nobody waits for", w.api.answer(as(w.owner), w.owner, q.ID, true), 404)
	w.api.forgetQuestions(context.Background())
	if len(w.screens.of(w.owner)) != 0 {
		t.Error("the question is still on the screen")
	}
	w.knocks(l, "Max", "a") // and the address may ask again
}

func TestAPlaceNobodyComesForIsFreeAgain(t *testing.T) {
	w := newWorld(t)
	pass := w.clock()
	l := w.asking(w.chat, 1)
	lost := w.knocks(l, "Max", "a")
	if err := w.says(w.owner, true); err != nil {
		t.Fatal(err)
	}
	pass(placeKept)
	w.api.forgetQuestions(context.Background())
	if n := w.count(insideSQL); n != 0 {
		t.Fatal("the place is still taken")
	}
	w.wantState("too late", lost, waitNoAnswer)
	if came, err := w.api.channelGuests(context.Background(), w.chat); err != nil || len(came.Guests)+len(came.Left) != 0 {
		t.Errorf("a line says that somebody came: %+v, %v", came, err)
	}

	came := w.knocks(l, "Mia", "b")
	if err := w.says(w.owner, true); err != nil {
		t.Fatal(err)
	}
	w.poll(came)
	pass(placeKept)
	w.api.forgetQuestions(context.Background())
	if n := w.count(insideSQL); n != 1 {
		t.Fatal("somebody whose page came lost the visit")
	}
}

// Asking changes nothing: the visit this browser has goes on until the yes.
func TestAskingLeavesTheVisitBeforeAlone(t *testing.T) {
	w := newWorld(t)
	l := w.asking(w.chat, 1)
	before := w.comeIn(l.ID)
	e := entryAt(l, "Max", "a")
	e.before = before
	_, asks, err := w.api.enter(context.Background(), e)
	if !errors.Is(err, errAsk) {
		t.Fatal(err)
	}
	handle, err := w.api.ask(context.Background(), e, *asks)
	if err != nil {
		t.Fatal(err)
	}
	w.wantState("their own place is no reason", handle, waitOpen)
	if !w.inside(before) || w.gone.count() != 0 {
		t.Fatal("asking ended the visit")
	}
	if err := w.says(w.owner, true); err != nil {
		t.Fatal(err)
	}
	if w.inside(before) || w.count(insideSQL) != 1 {
		t.Error("the yes did not end the visit before")
	}
}

// The first yes is held up in the database while the others come.
func TestManyAnswersAtOnceCountOnce(t *testing.T) {
	w := newWorld(t)
	handle := w.knocks(w.asking(w.chat, 10), "Max", "a")
	q := w.question(w.owner)
	ctx := context.Background()
	first := make(chan error, 1)
	err := pgx.BeginFunc(ctx, w.p, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT 1 FROM instance_settings FOR UPDATE`); err != nil {
			return err
		}
		go func() { first <- w.api.answer(as(w.owner), w.owner, q.ID, true) }()
		if err := w.waitForLock(); err != nil {
			return err
		}
		var others sync.WaitGroup
		for i := range 8 {
			others.Go(func() {
				if err := w.api.answer(as(w.member), w.member, q.ID, i%2 == 0); status(err) != 404 {
					t.Errorf("a later answer: %v", err)
				}
			})
		}
		others.Wait()
		w.wantState("while the yes is carried out", handle, waitOpen)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := <-first; err != nil {
		t.Fatalf("the first answer: %v", err)
	}
	if n := w.count(`SELECT COUNT(*) FROM guests`); n != 1 {
		t.Fatalf("%d came in", n)
	}
}

// Whoever is quicker: after the link is closed or guests are paused nobody is
// inside whom a yes let in later.
func TestAYesAgainstClosingTheLink(t *testing.T) {
	w := newWorld(t)
	var l *Link
	var q wire.GuestRequest
	racetest.Sweep(t, racetest.Rounds(8, 150), 2,
		func(int) {
			w.noGuests()
			w.api.waiting, w.api.doors = newWaiting(), newDoorLimits()
			w.screens.open = map[uuid.UUID][]wire.GuestRequest{}
			l = w.asking(w.chat, 10)
			w.knocks(l, "Max", "a")
			q = w.question(w.owner)
		},
		func(_, i int) error {
			if i == 0 {
				return w.api.closeLink(as(w.owner), w.owner, l.ID)
			}
			return w.api.answer(as(w.owner), w.owner, q.ID, true)
		},
		func(round int, r racetest.Round) string {
			if n := w.count(insideSQL); n != 0 || r.Errs[0] != nil {
				return fmt.Sprintf("round %d: %d guests are inside, closing: %v", round, n, r.Errs[0])
			}
			return refusedWith(r, 404)
		}).FailOnViolation(t)
}

func TestTheServerForgetsQuestionsByItself(t *testing.T) {
	w := newWorld(t)
	pass := w.clock()
	w.knocks(w.asking(w.chat, 10), "Max", "a")
	pass(pageLost)
	w.api.lookEvery = time.Millisecond
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); w.api.Run(ctx) }()
	defer func() { stop(); <-done }()
	for end := time.Now().Add(20 * time.Second); len(w.screens.of(w.owner)) != 0; time.Sleep(time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("the question is still on the screen")
		}
	}
}
