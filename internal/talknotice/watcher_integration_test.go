//go:build integration

package talknotice

import (
	"context"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/testutil"
)

type watcherFixture struct {
	t      *testing.T
	p      *db.Pool
	now    time.Time
	mu     sync.Mutex
	active map[uuid.UUID][]uuid.UUID
	grace  map[uuid.UUID][]uuid.UUID
	fired  []Waiting
}

func newWatcherFixture(t *testing.T, openSwitch bool) (*watcherFixture, *Watcher) {
	t.Helper()
	if !openSwitch {
		t.Cleanup(ShutForTests())
	}
	p := testutil.DB(t)
	testutil.Reset(t, p)
	f := &watcherFixture{
		t:      t,
		p:      p,
		now:    time.Date(2026, 12, 25, 18, 0, 0, 0, time.UTC),
		active: map[uuid.UUID][]uuid.UUID{},
		grace:  map[uuid.UUID][]uuid.UUID{},
	}
	return f, f.newWatcher()
}

func (f *watcherFixture) newWatcher() *Watcher {
	return NewWatcher(&Watcher{
		DB:            f.p,
		ActiveMembers: f.activeOf,
		VoiceMembers:  f.voiceOf,
		Now:           func() time.Time { return f.now },
		OnWaiting: func(_ context.Context, w Waiting) {
			f.mu.Lock()
			f.fired = append(f.fired, w)
			f.mu.Unlock()
		},
	})
}

func (f *watcherFixture) activeOf(ch uuid.UUID) []uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.active[ch])
}

func (f *watcherFixture) voiceOf(ch uuid.UUID) []uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := slices.Clone(f.active[ch])
	for _, id := range f.grace[ch] {
		if !slices.Contains(out, id) {
			out = append(out, id)
		}
	}
	return out
}

func (f *watcherFixture) seat(w *Watcher, user, room uuid.UUID, resumed bool) {
	f.mu.Lock()
	if !slices.Contains(f.active[room], user) {
		f.active[room] = append(f.active[room], user)
	}
	f.grace[room] = slices.DeleteFunc(f.grace[room], func(id uuid.UUID) bool { return id == user })
	f.mu.Unlock()
	w.OnPresence(user, room, true, resumed)
}

func (f *watcherFixture) unseat(w *Watcher, user, room uuid.UUID) {
	f.mu.Lock()
	f.active[room] = slices.DeleteFunc(f.active[room], func(id uuid.UUID) bool { return id == user })
	f.grace[room] = slices.DeleteFunc(f.grace[room], func(id uuid.UUID) bool { return id == user })
	f.mu.Unlock()
	w.OnPresence(user, room, false, false)
}

func (f *watcherFixture) dropToGrace(user, room uuid.UUID) {
	f.mu.Lock()
	f.active[room] = slices.DeleteFunc(f.active[room], func(id uuid.UUID) bool { return id == user })
	if !slices.Contains(f.grace[room], user) {
		f.grace[room] = append(f.grace[room], user)
	}
	f.mu.Unlock()
}

func (f *watcherFixture) reconnectFromGrace(user, room uuid.UUID) {
	f.mu.Lock()
	f.grace[room] = slices.DeleteFunc(f.grace[room], func(id uuid.UUID) bool { return id == user })
	if !slices.Contains(f.active[room], user) {
		f.active[room] = append(f.active[room], user)
	}
	f.mu.Unlock()
}

func (f *watcherFixture) member(name string) uuid.UUID {
	f.t.Helper()
	var id uuid.UUID
	if err := f.p.QueryRow(context.Background(),
		`INSERT INTO users (username, display_name, password_hash) VALUES ($1, $1, 'test-only-unused') RETURNING id`, name,
	).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	return id
}

func (f *watcherFixture) guest(name string) uuid.UUID {
	f.t.Helper()
	id := perm.NewGuestID()
	if _, err := f.p.Exec(context.Background(),
		`INSERT INTO users (id, username, display_name, password_hash, is_guest) VALUES ($1, $2, $2, '!guest', TRUE)`, id, name,
	); err != nil {
		f.t.Fatal(err)
	}
	return id
}

func (f *watcherFixture) bot(name string) uuid.UUID {
	f.t.Helper()
	var id uuid.UUID
	if err := f.p.QueryRow(context.Background(),
		`INSERT INTO users (username, display_name, password_hash, is_bot) VALUES ($1, $1, '!bot', TRUE) RETURNING id`, name,
	).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	return id
}

func (f *watcherFixture) talk(name string) uuid.UUID {
	f.t.Helper()
	var id uuid.UUID
	if err := f.p.QueryRow(context.Background(),
		`INSERT INTO channels (name, type) VALUES ($1, 'voice') RETURNING id`, name,
	).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	return id
}

func (f *watcherFixture) lobby(name string) uuid.UUID {
	f.t.Helper()
	var id uuid.UUID
	if err := f.p.QueryRow(context.Background(),
		`INSERT INTO channels (name, type, is_lobby) VALUES ($1, 'voice', TRUE) RETURNING id`, name,
	).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	return id
}

func (f *watcherFixture) tempTalk(name string, lobby uuid.UUID) uuid.UUID {
	f.t.Helper()
	var id uuid.UUID
	if err := f.p.QueryRow(context.Background(),
		`INSERT INTO channels (name, type, is_temp, lobby_id) VALUES ($1, 'voice', TRUE, $2) RETURNING id`, name, lobby,
	).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	return id
}

func (f *watcherFixture) dmTalk(name string) uuid.UUID {
	f.t.Helper()
	ctx := context.Background()
	var dmID, chID uuid.UUID
	if err := f.p.QueryRow(ctx, `INSERT INTO channels (name, type) VALUES ('dm-' || $1, 'dm') RETURNING id`, name).Scan(&dmID); err != nil {
		f.t.Fatal(err)
	}
	if err := f.p.QueryRow(ctx,
		`INSERT INTO channels (name, type, is_temp, dm_id) VALUES ($1, 'voice', TRUE, $2) RETURNING id`, name, dmID,
	).Scan(&chID); err != nil {
		f.t.Fatal(err)
	}
	return chID
}

func (f *watcherFixture) seenAt(ch uuid.UUID) (time.Time, bool) {
	f.t.Helper()
	var at time.Time
	err := f.p.QueryRow(context.Background(), `SELECT seen_at FROM talk_occupied WHERE channel_id = $1`, ch).Scan(&at)
	if err != nil {
		return time.Time{}, false
	}
	return at.UTC(), true
}

func (f *watcherFixture) occupiedRows() int {
	f.t.Helper()
	var n int
	if err := f.p.QueryRow(context.Background(), `SELECT COUNT(*) FROM talk_occupied`).Scan(&n); err != nil {
		f.t.Fatal(err)
	}
	return n
}

func (f *watcherFixture) advance(w *Watcher, d time.Duration) {
	f.now = f.now.Add(d)
	w.Step(context.Background())
}

func (f *watcherFixture) takeFired() []Waiting {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := f.fired
	f.fired = nil
	return out
}

func TestWatcherDoesNothingWhileShut(t *testing.T) {
	f, w := newWatcherFixture(t, false)
	alice, talk := f.member("alice"), f.talk("lounge")
	f.seat(w, alice, talk, false)
	w.Step(context.Background())
	f.advance(w, 2*time.Minute)
	if got := f.takeFired(); len(got) != 0 {
		t.Fatalf("fired while shut: %+v", got)
	}
	if n := f.occupiedRows(); n != 0 {
		t.Fatalf("%d talk_occupied rows while shut", n)
	}
}

func TestWatcherCoalescesTenJoinersAndWaitsSixtySeconds(t *testing.T) {
	f, w := newWatcherFixture(t, true)
	ctx := context.Background()
	talk := f.talk("lounge")
	members := make([]uuid.UUID, 10)
	for i := range members {
		members[i] = f.member(fmt.Sprintf("user%d", i))
	}

	f.seat(w, members[0], talk, false)
	w.Step(ctx)
	for i := 1; i < len(members); i++ {
		f.advance(w, 5*time.Second)
		f.seat(w, members[i], talk, false)
		w.Step(ctx)
	}
	// At T=59s (14s after the last join, 59s after the first): still waiting.
	f.advance(w, 14*time.Second)
	if got := f.takeFired(); len(got) != 0 {
		t.Fatalf("fired too early at 59s: %+v", got)
	}
	// At T=60s: exactly one notice with all 10 members in join order.
	f.advance(w, time.Second)
	got := f.takeFired()
	if len(got) != 1 || got[0].ChannelID != talk || got[0].StarterID != members[0] || !slices.Equal(got[0].Members, members) {
		t.Fatalf("got %+v, want 1 waiting with starter=%s members=%v", got, members[0], members)
	}
	if at, ok := f.seenAt(talk); !ok || !at.Equal(f.now) {
		t.Fatalf("talk_occupied=%v (%v), want %v", at, ok, f.now)
	}
}

func TestWatcherCancelsWhenEveryoneLeavesBeforeSixtySeconds(t *testing.T) {
	f, w := newWatcherFixture(t, true)
	ctx := context.Background()
	alice, bob, talk := f.member("alice"), f.member("bob"), f.talk("lounge")

	// Alice leaves after 30s: no notice, no talk_occupied row, no leaked state.
	f.seat(w, alice, talk, false)
	w.Step(ctx)
	f.advance(w, 30*time.Second)
	f.unseat(w, alice, talk)
	w.Step(ctx)
	f.advance(w, 30*time.Second)
	if got := f.takeFired(); len(got) != 0 || f.occupiedRows() != 0 || len(w.talks) != 0 {
		t.Fatalf("quick leave: fired=%+v occupied=%d tracked=%d", got, f.occupiedRows(), len(w.talks))
	}

	// Alice joins while a switch-off member is present (so the room stays
	// non-empty), leaves at 30s, and Bob joins at 40s: Bob must wait a full 60s
	// rather than inheriting Alice's half-elapsed countdown.
	quiet := f.member("quiet")
	if err := saveMayBeNamed(ctx, f.p, quiet, false); err != nil {
		t.Fatal(err)
	}
	talk2 := f.talk("side")
	f.seat(w, quiet, talk2, false)
	f.seat(w, alice, talk2, false)
	w.Step(ctx)
	f.advance(w, 30*time.Second)
	f.unseat(w, alice, talk2)
	w.Step(ctx)
	f.advance(w, 10*time.Second)
	f.seat(w, bob, talk2, false)
	w.Step(ctx)
	f.advance(w, 20*time.Second) // T=60s from Alice's join, only 20s for Bob
	if got := f.takeFired(); len(got) != 0 {
		t.Fatalf("bob inherited alice's countdown: %+v", got)
	}
	f.advance(w, 40*time.Second) // T=100s, full 60s for Bob
	if got := f.takeFired(); len(got) != 1 || got[0].StarterID != bob {
		t.Fatalf("bob full wait: got %+v", got)
	}

	// Alice joins, Bob joins 20s later, Alice leaves at 30s -> Bob still triggers at 60s.
	f.seat(w, alice, talk, false)
	w.Step(ctx)
	f.advance(w, 20*time.Second)
	f.seat(w, bob, talk, false)
	w.Step(ctx)
	f.advance(w, 10*time.Second)
	f.unseat(w, alice, talk)
	w.Step(ctx)
	f.advance(w, 30*time.Second)
	got := f.takeFired()
	if len(got) != 1 || got[0].StarterID != bob || !slices.Equal(got[0].Members, []uuid.UUID{bob}) {
		t.Fatalf("starter handoff: got %+v", got)
	}
}

func TestWatcherWritesTalkOccupiedOnceAMinuteAndRequiresTenMinutesEmpty(t *testing.T) {
	f, w := newWatcherFixture(t, true)
	ctx := context.Background()
	alice, bob, carol, talk := f.member("alice"), f.member("bob"), f.member("carol"), f.talk("lounge")

	f.seat(w, alice, talk, false)
	w.Step(ctx)
	f.advance(w, time.Minute)
	if len(f.takeFired()) != 1 {
		t.Fatal("expected initial notice")
	}
	firstSeen, _ := f.seenAt(talk)

	// One-minute heartbeats advance seen_at without firing another notice.
	f.advance(w, 59*time.Second)
	if at, _ := f.seenAt(talk); !at.Equal(firstSeen) {
		t.Fatalf("seen_at updated before 1m: %v != %v", at, firstSeen)
	}
	f.advance(w, time.Second)
	secondSeen, _ := f.seenAt(talk)
	if !secondSeen.Equal(firstSeen.Add(time.Minute)) || len(f.takeFired()) != 0 {
		t.Fatalf("heartbeat at 2m: seen=%v want %v", secondSeen, firstSeen.Add(time.Minute))
	}
	f.unseat(w, alice, talk)
	w.Step(ctx)
	if len(w.talks) != 0 {
		t.Fatalf("state leaked after leave: %d talks", len(w.talks))
	}

	// Joining 9m59s after last heartbeat does not arm a notice, but refreshes talk_occupied at +1m.
	f.advance(w, 9*time.Minute+59*time.Second)
	f.seat(w, bob, talk, false)
	w.Step(ctx)
	f.advance(w, time.Minute)
	if len(f.takeFired()) != 0 {
		t.Fatal("fired when Talk was empty less than 10 minutes")
	}
	thirdSeen, _ := f.seenAt(talk)
	if !thirdSeen.Equal(f.now) {
		t.Fatalf("occupied heartbeat after quiet join: seen=%v want %v", thirdSeen, f.now)
	}
	f.unseat(w, bob, talk)
	w.Step(ctx)

	// Joining 10m00s after last heartbeat arms a notice and fires 60s later.
	f.advance(w, 10*time.Minute)
	f.seat(w, carol, talk, false)
	w.Step(ctx)
	f.advance(w, time.Minute)
	if got := f.takeFired(); len(got) != 1 || got[0].StarterID != carol {
		t.Fatalf("after 10m empty: got %+v", got)
	}
}

func TestWatcherUsesDatabaseClockWhenNoClockIsHandedIn(t *testing.T) {
	f, _ := newWatcherFixture(t, true)
	ctx := context.Background()
	alice, talk := f.member("alice"), f.talk("lounge")
	w := NewWatcher(&Watcher{DB: f.p, ActiveMembers: f.activeOf, VoiceMembers: f.voiceOf})

	f.seat(w, alice, talk, true)
	w.Step(ctx)
	at, ok := f.seenAt(talk)
	if !ok {
		t.Fatal("talk_occupied not written")
	}
	var dbNow time.Time
	if err := f.p.QueryRow(ctx, `SELECT NOW()`).Scan(&dbNow); err != nil {
		t.Fatal(err)
	}
	if delta := dbNow.Sub(at).Abs(); delta > 5*time.Second {
		t.Fatalf("seen_at %v differs from DB NOW() %v by %v", at, dbNow, delta)
	}
}

func TestWatcherAcrossRestartAndResumedCalls(t *testing.T) {
	f, w := newWatcherFixture(t, true)
	ctx := context.Background()
	alice, bob, carol := f.member("alice"), f.member("bob"), f.member("carol")
	talkA, talkB, talkC := f.talk("a"), f.talk("b"), f.talk("c")

	// All three Talks were occupied at T=1m before the server stopped.
	for _, ch := range []uuid.UUID{talkA, talkB, talkC} {
		f.seat(w, alice, ch, true)
	}
	w.Step(ctx)

	// Phone back after 2 min and 6 min: even a non-resumed join sees <10m empty.
	for _, away := range []time.Duration{2 * time.Minute, 4 * time.Minute} {
		f.now = f.now.Add(away)
		w = f.newWatcher()
		f.active = map[uuid.UUID][]uuid.UUID{}
		f.seat(w, alice, talkA, true)
		w.Step(ctx)
		f.advance(w, time.Minute)
		if got := f.takeFired(); len(got) != 0 {
			t.Fatalf("after %v: resumed phone fired %+v", away, got)
		}
	}

	// Server away for 20 minutes: talk_occupied in DB is 20m old.
	f.now = f.now.Add(20 * time.Minute)
	f.active = map[uuid.UUID][]uuid.UUID{}
	w = f.newWatcher()

	// Alice's phone resumes Talk A (resumed=true): no notice, refreshes talk_occupied.
	f.seat(w, alice, talkA, true)
	w.Step(ctx)
	// Bob joins Talk A 10s later while Alice is seated: still no notice.
	f.advance(w, 10*time.Second)
	f.seat(w, bob, talkA, false)
	w.Step(ctx)
	f.advance(w, time.Minute)
	if got := f.takeFired(); len(got) != 0 {
		t.Fatalf("resumed Talk A fired: %+v", got)
	}

	// Phone back after 30 minutes into Talk B (resumed=true): no notice.
	f.now = f.now.Add(10 * time.Minute)
	f.seat(w, alice, talkB, true)
	w.Step(ctx)
	f.advance(w, time.Minute)
	if got := f.takeFired(); len(got) != 0 {
		t.Fatalf("resumed Talk B after 30m fired: %+v", got)
	}

	// Somebody new the same evening freshly joins Talk C (empty > 10m): ONE notice.
	f.seat(w, carol, talkC, false)
	w.Step(ctx)
	f.advance(w, time.Minute)
	if got := f.takeFired(); len(got) != 1 || got[0].ChannelID != talkC || got[0].StarterID != carol {
		t.Fatalf("new joiner in Talk C: got %+v", got)
	}
}

func TestWatcherDropsGuestsBotsAndSwitchOffBeforeAnything(t *testing.T) {
	f, w := newWatcherFixture(t, true)
	ctx := context.Background()
	talk := f.talk("lounge")
	guest, bot, quiet, alice := f.guest("guest-max"), f.bot("helper"), f.member("quiet"), f.member("alice")

	// Even with explicit prefs rows, guests and bots are dropped before may_be_named.
	for _, id := range []uuid.UUID{guest, bot} {
		if _, err := f.p.Exec(ctx, `INSERT INTO talk_notice_prefs (user_id, may_be_named) VALUES ($1, TRUE)`, id); err != nil {
			t.Fatal(err)
		}
	}
	if err := saveMayBeNamed(ctx, f.p, quiet, false); err != nil {
		t.Fatal(err)
	}

	for _, id := range []uuid.UUID{guest, bot, quiet} {
		f.seat(w, id, talk, false)
	}
	w.Step(ctx)
	f.advance(w, 2*time.Minute)
	if got := f.takeFired(); len(got) != 0 || f.occupiedRows() != 0 || len(w.talks) != 0 {
		t.Fatalf("guest/bot/quiet must not count: fired=%+v occupied=%d tracked=%d", got, f.occupiedRows(), len(w.talks))
	}

	// Alice joins beside them: only Alice is named and counted.
	f.seat(w, alice, talk, false)
	w.Step(ctx)
	f.advance(w, time.Minute)
	got := f.takeFired()
	if len(got) != 1 || got[0].StarterID != alice || !slices.Equal(got[0].Members, []uuid.UUID{alice}) {
		t.Fatalf("got %+v, want only alice", got)
	}

	// Flipping may_be_named off mid-wait cancels the notice.
	talk2 := f.talk("quiet-room")
	f.seat(w, alice, talk2, false)
	w.Step(ctx)
	f.advance(w, 30*time.Second)
	if err := saveMayBeNamed(ctx, f.p, alice, false); err != nil {
		t.Fatal(err)
	}
	f.advance(w, 30*time.Second)
	if got := f.takeFired(); len(got) != 0 {
		t.Fatalf("switch off mid-wait still fired: %+v", got)
	}

	// A former guest who became a member (same ffffffffffff id suffix, is_guest=FALSE) counts.
	if _, err := f.p.Exec(ctx, `UPDATE users SET is_guest = FALSE WHERE id = $1`, guest); err != nil {
		t.Fatal(err)
	}
	talk3 := f.talk("welcome")
	f.seat(w, guest, talk3, false)
	w.Step(ctx)
	f.advance(w, time.Minute)
	if got := f.takeFired(); len(got) != 1 || !slices.Equal(got[0].Members, []uuid.UUID{guest}) {
		t.Fatalf("former guest now member: got %+v", got)
	}
}

func TestWatcherIgnoresGraceSeats(t *testing.T) {
	f, w := newWatcherFixture(t, true)
	ctx := context.Background()
	alice, talk := f.member("alice"), f.talk("lounge")

	// Drops into grace before 60s ends: no notice, no talk_occupied.
	f.seat(w, alice, talk, false)
	w.Step(ctx)
	f.advance(w, 40*time.Second)
	f.dropToGrace(alice, talk)
	f.advance(w, 20*time.Second)
	if got := f.takeFired(); len(got) != 0 || f.occupiedRows() != 0 {
		t.Fatalf("grace seat counted at fire: fired=%+v occupied=%d", got, f.occupiedRows())
	}
	f.unseat(w, alice, talk)
	w.Step(ctx)

	// During an occupied Talk, a seat in grace does not bump talk_occupied,
	// and reconnecting within grace resumes heartbeats without a new OnPresence.
	f.seat(w, alice, talk, false)
	w.Step(ctx)
	f.advance(w, time.Minute)
	if len(f.takeFired()) != 1 {
		t.Fatal("expected initial fire")
	}
	atFire, _ := f.seenAt(talk)
	f.dropToGrace(alice, talk)
	f.advance(w, time.Minute)
	if at, _ := f.seenAt(talk); !at.Equal(atFire) {
		t.Fatalf("grace seat bumped talk_occupied from %v to %v", atFire, at)
	}
	f.reconnectFromGrace(alice, talk)
	f.advance(w, time.Minute)
	if at, _ := f.seenAt(talk); !at.Equal(f.now) {
		t.Fatalf("reconnected seat did not resume heartbeat: seen=%v want %v", at, f.now)
	}
}

func TestWatcherCountsTempTalkAsLobbyAndIgnoresConversationTalk(t *testing.T) {
	f, w := newWatcherFixture(t, true)
	ctx := context.Background()
	alice, bob := f.member("alice"), f.member("bob")
	lobby := f.lobby("hangout")
	temp1, temp2 := f.tempTalk("hangout-1", lobby), f.tempTalk("hangout-2", lobby)
	dm := f.dmTalk("call")

	// Two temp Talks of one lobby coalesce into ONE notice on the lobby.
	f.seat(w, alice, temp1, false)
	w.Step(ctx)
	f.advance(w, 20*time.Second)
	f.seat(w, bob, temp2, false)
	w.Step(ctx)
	f.advance(w, 40*time.Second)
	got := f.takeFired()
	if len(got) != 1 || got[0].ChannelID != lobby || !slices.Equal(got[0].Members, []uuid.UUID{alice, bob}) {
		t.Fatalf("lobby temp talks: got %+v", got)
	}
	if _, ok := f.seenAt(lobby); !ok {
		t.Fatal("talk_occupied not keyed by lobby_id")
	}
	if _, ok := f.seenAt(temp1); ok {
		t.Fatal("talk_occupied must not be keyed by temp Talk id")
	}

	// Deleting temp1 before leave still cleans up cleanly via roomToTarget.
	if _, err := f.p.Exec(ctx, `DELETE FROM channels WHERE id = $1`, temp1); err != nil {
		t.Fatal(err)
	}
	f.unseat(w, alice, temp1)
	f.unseat(w, bob, temp2)
	w.Step(ctx)
	if len(w.talks) != 0 || len(w.roomToTarget) != 0 {
		t.Fatalf("leaked temp talk tracking: talks=%d rooms=%d", len(w.talks), len(w.roomToTarget))
	}

	// Conversation Talks never count.
	f.seat(w, alice, dm, false)
	w.Step(ctx)
	f.advance(w, 2*time.Minute)
	if got := f.takeFired(); len(got) != 0 {
		t.Fatalf("DM Talk fired: %+v", got)
	}
	if _, ok := f.seenAt(dm); ok {
		t.Fatal("DM Talk wrote talk_occupied")
	}
}

func TestWatcherHandlesDeletedTalkAndRunLoop(t *testing.T) {
	f, _ := newWatcherFixture(t, true)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	alice, talk, doomed := f.member("alice"), f.talk("lounge"), f.talk("doomed")

	// Deleted Talk before countdown fires: writeOccupied sees FK violation and does not fire.
	wStep := f.newWatcher()
	f.seat(wStep, alice, doomed, false)
	wStep.Step(ctx)
	if _, err := f.p.Exec(ctx, `DELETE FROM channels WHERE id = $1`, doomed); err != nil {
		t.Fatal(err)
	}
	f.advance(wStep, time.Minute)
	if got := f.takeFired(); len(got) != 0 || len(wStep.talks) != 0 {
		t.Fatalf("deleted talk fired=%+v tracked=%d", got, len(wStep.talks))
	}

	// Deleted occupied Talk cleans up on its next heartbeat; a dropped leave
	// event also self-heals on the next heartbeat.
	doomed2, orphan := f.talk("doomed-occupied"), f.talk("orphan")
	f.seat(wStep, alice, doomed2, true)
	f.seat(wStep, alice, orphan, true)
	wStep.Step(ctx)
	if _, err := f.p.Exec(ctx, `DELETE FROM channels WHERE id = $1`, doomed2); err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	delete(f.active, orphan)
	f.mu.Unlock()
	f.advance(wStep, time.Minute)
	if len(wStep.talks) != 0 || len(wStep.roomToTarget) != 0 {
		t.Fatalf("occupied cleanup failed: talks=%d rooms=%d", len(wStep.talks), len(wStep.roomToTarget))
	}

	// Database outage: watcher fails closed without panicking or firing.
	dead, err := db.Connect(ctx, f.p.Config().ConnString())
	if err != nil {
		t.Fatal(err)
	}
	dead.Close()
	wDead := NewWatcher(&Watcher{DB: dead, ActiveMembers: f.activeOf, Now: func() time.Time { return f.now }})
	wDead.OnPresence(alice, talk, true, false)
	wDead.Step(ctx)
	wDead.talks[talk] = &watchedTalk{rooms: map[uuid.UUID]struct{}{talk: {}}, fireAt: f.now, nextOccupy: f.now}
	wDead.Step(ctx)
	wDead.talks[talk] = &watchedTalk{rooms: map[uuid.UUID]struct{}{talk: {}}, occupied: true, nextOccupy: f.now}
	wDead.Step(ctx)

	// Run loop fires on its real timer and exits when ctx is cancelled.
	fired := make(chan Waiting, 1)
	wRun := NewWatcher(&Watcher{
		DB:            f.p,
		ActiveMembers: f.activeOf,
		VoiceMembers:  f.voiceOf,
		WaitDelay:     15 * time.Millisecond,
		OccupyEvery:   15 * time.Millisecond,
		OnWaiting:     func(_ context.Context, w Waiting) { fired <- w },
	})
	done := make(chan struct{})
	go func() {
		wRun.Run(ctx)
		close(done)
	}()
	f.seat(wRun, alice, talk, false)
	select {
	case got := <-fired:
		if got.ChannelID != talk || got.StarterID != alice {
			t.Fatalf("Run fired %+v", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Run did not fire waiting notice")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Run did not stop on cancel")
	}

	// OnPresence never blocks even when flooded beyond maxPending without Run.
	wFlood := f.newWatcher()
	for range maxPending + 50 {
		wFlood.OnPresence(alice, talk, true, false)
	}
	if n := len(wFlood.takePending()); n != maxPending {
		t.Fatalf("pending len=%d, want cap %d", n, maxPending)
	}
}

// Somebody who may not be named keeps the room watched after everybody who
// counts has left. The next member still has the full 60 seconds before the
// Talk counts as occupied.
func TestWatcherWaitsTheFullCountdownBesideSomebodyWhoMayNotBeNamed(t *testing.T) {
	f, w := newWatcherFixture(t, true)
	ctx := context.Background()
	alice, bob, dave, guest := f.member("alice"), f.member("bob"), f.member("dave"), f.guest("guest-max")
	talk := f.talk("lounge")

	f.seat(w, alice, talk, false)
	w.Step(ctx)
	f.advance(w, time.Minute)
	f.takeFired()
	f.seat(w, guest, talk, false)
	f.unseat(w, alice, talk)
	w.Step(ctx)
	f.advance(w, 11*time.Minute)

	f.advance(w, 50*time.Second)
	f.seat(w, bob, talk, false)
	w.Step(ctx)
	seenBefore, _ := f.seenAt(talk)
	f.advance(w, 10*time.Second)
	if at, _ := f.seenAt(talk); !at.Equal(seenBefore) {
		t.Fatalf("Talk counts as occupied 10s into the countdown: seen=%v, before %v", at, seenBefore)
	}
	f.advance(w, 45*time.Second)
	f.unseat(w, bob, talk)
	w.Step(ctx)

	f.advance(w, 30*time.Second)
	f.seat(w, dave, talk, false)
	w.Step(ctx)
	f.advance(w, time.Minute)
	if got := f.takeFired(); len(got) != 1 || got[0].StarterID != dave {
		t.Fatalf("notice after a countdown nobody finished: got %+v, want dave's", got)
	}
}
