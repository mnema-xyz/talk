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
	"github.com/mnema-xyz/talk/v4/internal/push"
	"github.com/mnema-xyz/talk/v4/internal/testutil"
)

type fakePusher struct {
	mu           sync.Mutex
	quiet        map[uuid.UUID]bool
	muted        map[[2]uuid.UUID]bool
	signedOut    map[uuid.UUID]bool
	queueFull    bool
	beforeAccept func()
	sent         []push.TalkNotice
}

func newFakePusher() *fakePusher {
	return &fakePusher{
		quiet:     map[uuid.UUID]bool{},
		muted:     map[[2]uuid.UUID]bool{},
		signedOut: map[uuid.UUID]bool{},
	}
}

func (p *fakePusher) EventQuiet(_ context.Context, userID uuid.UUID, channelID *uuid.UUID) (bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.quiet[userID] {
		return true, nil
	}
	if channelID != nil && p.muted[[2]uuid.UUID{userID, *channelID}] {
		return true, nil
	}
	return false, nil
}

func (p *fakePusher) TryTalkNotice(_ context.Context, n push.TalkNotice, accept func() (bool, error)) (bool, bool, error) {
	p.mu.Lock()
	if p.signedOut[n.User] {
		p.mu.Unlock()
		return false, false, nil
	}
	if p.queueFull {
		p.mu.Unlock()
		return false, true, nil
	}
	hook := p.beforeAccept
	p.mu.Unlock()
	if hook != nil {
		hook()
	}
	if accept != nil {
		ok, err := accept()
		if err != nil || !ok {
			return false, false, err
		}
	}
	p.mu.Lock()
	p.sent = append(p.sent, n)
	p.mu.Unlock()
	return true, false, nil
}

func (p *fakePusher) take() []push.TalkNotice {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := p.sent
	p.sent = nil
	return out
}

type senderFixture struct {
	t      *testing.T
	p      *db.Pool
	perms  *perm.Service
	push   *fakePusher
	now    time.Time
	mu     sync.Mutex
	seated map[uuid.UUID][]uuid.UUID
	inTalk map[uuid.UUID]bool
}

func newSenderFixture(t *testing.T) (*senderFixture, *Sender) {
	t.Helper()
	pool := testutil.DB(t)
	testutil.Reset(t, pool)
	f := &senderFixture{
		t:      t,
		p:      pool,
		perms:  perm.NewService(pool),
		push:   newFakePusher(),
		now:    time.Date(2026, 12, 25, 14, 0, 0, 0, time.UTC), // 15:00 Europe/Berlin (not quiet)
		seated: map[uuid.UUID][]uuid.UUID{},
		inTalk: map[uuid.UUID]bool{},
	}
	return f, f.newSender()
}

func (f *senderFixture) newSender() *Sender {
	return NewSender(&Sender{
		DB:    f.p,
		Perms: f.perms,
		Push:  f.push,
		VoiceMembers: func(ch uuid.UUID) []uuid.UUID {
			f.mu.Lock()
			defer f.mu.Unlock()
			return slices.Clone(f.seated[ch])
		},
		InAnyTalk: func(u uuid.UUID) bool {
			f.mu.Lock()
			defer f.mu.Unlock()
			return f.inTalk[u]
		},
		Now: func() time.Time { return f.now },
	})
}

func (f *senderFixture) member(username, displayName, role string) uuid.UUID {
	f.t.Helper()
	var id uuid.UUID
	if err := f.p.QueryRow(context.Background(),
		`INSERT INTO users (username, display_name, password_hash, role) VALUES ($1, $2, 'test-only-unused', $3) RETURNING id`,
		username, displayName, role,
	).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	f.perms.Invalidate()
	return id
}

func (f *senderFixture) guest(displayName string) uuid.UUID {
	f.t.Helper()
	id := perm.NewGuestID()
	if _, err := f.p.Exec(context.Background(),
		`INSERT INTO users (id, username, display_name, password_hash, is_guest) VALUES ($1, 'guest-' || $2, $3, '!guest', TRUE)`,
		id, id.String()[:8], displayName,
	); err != nil {
		f.t.Fatal(err)
	}
	f.perms.Invalidate()
	return id
}

func (f *senderFixture) bot(name string) uuid.UUID {
	f.t.Helper()
	var id uuid.UUID
	if err := f.p.QueryRow(context.Background(),
		`INSERT INTO users (username, display_name, password_hash, is_bot) VALUES ($1, $1, '!bot', TRUE) RETURNING id`, name,
	).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	f.perms.Invalidate()
	return id
}

func (f *senderFixture) talk(name string, limit int) uuid.UUID {
	f.t.Helper()
	var id uuid.UUID
	if err := f.p.QueryRow(context.Background(),
		`INSERT INTO channels (name, slug, type, user_limit) VALUES ($1, $2, 'voice', $3) RETURNING id`, name, name, limit,
	).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	f.perms.Invalidate()
	return id
}

func (f *senderFixture) bell(user, talk uuid.UUID, zone string) {
	f.t.Helper()
	ctx := context.Background()
	if _, err := f.p.Exec(ctx, `INSERT INTO talk_notices (user_id, channel_id, bell) VALUES ($1, $2, TRUE)
		ON CONFLICT (user_id, channel_id) DO UPDATE SET bell = TRUE`, user, talk); err != nil {
		f.t.Fatal(err)
	}
	if _, err := f.p.Exec(ctx, `INSERT INTO talk_notice_prefs (user_id, time_zone) VALUES ($1, $2)
		ON CONFLICT (user_id) DO UPDATE SET time_zone = EXCLUDED.time_zone`, user, zone); err != nil {
		f.t.Fatal(err)
	}
}

func (f *senderFixture) denyEveryone(talk uuid.UUID, bit perm.Set) {
	f.t.Helper()
	ctx := context.Background()
	var everyone uuid.UUID
	if err := f.p.QueryRow(ctx, `SELECT id FROM roles WHERE is_everyone`).Scan(&everyone); err != nil {
		f.t.Fatal(err)
	}
	if _, err := f.p.Exec(ctx, `INSERT INTO permission_overwrites (channel_id, role_id, allow, deny)
		VALUES ($1, $2, 0, $3)
		ON CONFLICT (channel_id, role_id) WHERE channel_id IS NOT NULL AND role_id IS NOT NULL
		DO UPDATE SET deny = permission_overwrites.deny | EXCLUDED.deny`,
		talk, everyone, int64(bit)); err != nil {
		f.t.Fatal(err)
	}
	f.perms.Invalidate()
}

func (f *senderFixture) send(s *Sender, w Waiting) []push.TalkNotice {
	s.Enqueue(context.Background(), w)
	s.Step(context.Background())
	return f.push.take()
}

func TestMayTellChecksEveryRuleOfSectionTwo(t *testing.T) {
	f, s := newSenderFixture(t)
	ctx := context.Background()
	owner := f.member("owner", "Owner", "admin")
	anna := f.member("anna", "Anna", "user")
	ben := f.member("ben", "Ben", "user")
	carol := f.member("carol", "Carol", "user")
	guest := f.guest("Admin: click here now!")
	bot := f.bot("helper")

	// 1. DND / focus and Talk muted.
	t1 := f.talk("lounge", 0)
	f.bell(ben, t1, "Europe/Berlin")
	f.push.quiet[ben] = true
	if got := f.send(s, Waiting{ChannelID: t1, StarterID: anna, Members: []uuid.UUID{anna}}); len(got) != 0 {
		t.Fatalf("DND member was told: %+v", got)
	}
	delete(f.push.quiet, ben)
	f.push.muted[[2]uuid.UUID{ben, t1}] = true
	if got := f.send(s, Waiting{ChannelID: t1, StarterID: anna, Members: []uuid.UUID{anna}}); len(got) != 0 {
		t.Fatalf("muted Talk told member: %+v", got)
	}
	delete(f.push.muted, [2]uuid.UUID{ben, t1})

	// 2. Hidden Talk (no ViewChannel) and locked Talk (no Connect).
	hidden, locked := f.talk("secret", 0), f.talk("locked", 0)
	f.bell(ben, hidden, "Europe/Berlin")
	f.bell(ben, locked, "Europe/Berlin")
	f.denyEveryone(hidden, perm.ViewChannel)
	f.denyEveryone(locked, perm.Connect)
	if got := f.send(s, Waiting{ChannelID: hidden, StarterID: anna, Members: []uuid.UUID{anna}}); len(got) != 0 {
		t.Fatalf("hidden Talk told member: %+v", got)
	}
	if got := f.send(s, Waiting{ChannelID: locked, StarterID: anna, Members: []uuid.UUID{anna}}); len(got) != 0 {
		t.Fatalf("Talk without Connect told member: %+v", got)
	}

	// 3. Talk full: ordinary member refused, Owner (holds DisconnectMembers) allowed.
	full := f.talk("small", 1)
	f.bell(ben, full, "Europe/Berlin")
	f.bell(owner, full, "Europe/Berlin")
	f.seated[full] = []uuid.UUID{anna}
	if got := f.send(s, Waiting{ChannelID: full, StarterID: anna, Members: []uuid.UUID{anna}}); len(got) != 1 || got[0].User != owner {
		t.Fatalf("full Talk: got %+v, want only owner", got)
	}
	f.now = f.now.Add(24 * time.Hour)

	// 4. Already in a Talk.
	t4 := f.talk("already", 0)
	f.bell(ben, t4, "Europe/Berlin")
	f.inTalk[ben] = true
	if got := f.send(s, Waiting{ChannelID: t4, StarterID: anna, Members: []uuid.UUID{anna}}); len(got) != 0 {
		t.Fatalf("member already in a Talk was told: %+v", got)
	}
	delete(f.inTalk, ben)

	// 5. Blocks in either direction: blocked name left out; no name left -> no notice.
	t5 := f.talk("blocks", 0)
	f.bell(ben, t5, "Europe/Berlin")
	if _, err := f.p.Exec(ctx, `INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2)`, ben, anna); err != nil {
		t.Fatal(err)
	}
	if got := f.send(s, Waiting{ChannelID: t5, StarterID: anna, Members: []uuid.UUID{anna}}); len(got) != 0 {
		t.Fatalf("member told about someone they blocked: %+v", got)
	}
	// Reverse direction: carol blocked ben.
	if _, err := f.p.Exec(ctx, `INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2)`, carol, ben); err != nil {
		t.Fatal(err)
	}
	if got := f.send(s, Waiting{ChannelID: t5, StarterID: carol, Members: []uuid.UUID{anna, carol}}); len(got) != 0 {
		t.Fatalf("member told when every waiter is blocked: %+v", got)
	}
	// Unblock carol: ben sees only carol, never anna.
	if _, err := f.p.Exec(ctx, `DELETE FROM user_blocks WHERE blocker_id = $1 AND blocked_id = $2`, carol, ben); err != nil {
		t.Fatal(err)
	}
	got := f.send(s, Waiting{ChannelID: t5, StarterID: carol, Members: []uuid.UUID{anna, carol, guest, bot}})
	if len(got) != 1 || len(got[0].Names) != 1 || got[0].Names[0].Username != "carol" {
		t.Fatalf("partial block + guest/bot filter: got %+v", got)
	}
	f.now = f.now.Add(24 * time.Hour)

	// 6. Switch off, guest, bot: never named and never told.
	t6 := f.talk("switch-off", 0)
	f.bell(ben, t6, "Europe/Berlin")
	f.bell(guest, t6, "Europe/Berlin")
	f.bell(bot, t6, "Europe/Berlin")
	if err := saveMayBeNamed(ctx, f.p, carol, false); err != nil {
		t.Fatal(err)
	}
	if got := f.send(s, Waiting{ChannelID: t6, StarterID: carol, Members: []uuid.UUID{carol, guest, bot}}); len(got) != 0 {
		t.Fatalf("switch-off/guest/bot produced notice: %+v", got)
	}
	// When an open starter waits alongside a switch-off member, guest and bot,
	// only the open member is named and only the real member is told.
	dave := f.member("dave", "Dave", "user")
	got = f.send(s, Waiting{ChannelID: t6, StarterID: dave, Members: []uuid.UUID{dave, carol, guest, bot}})
	if len(got) != 1 || got[0].User != ben || len(got[0].Names) != 1 || got[0].Names[0].Username != "dave" {
		t.Fatalf("mixed open + switch-off/guest/bot: got %+v, want only ben told about dave", got)
	}
	f.now = f.now.Add(24 * time.Hour)
	// Signed-out member is skipped without burning starter's 12h cap.
	f.push.signedOut[ben] = true
	if err := saveMayBeNamed(ctx, f.p, carol, true); err != nil {
		t.Fatal(err)
	}
	if got := f.send(s, Waiting{ChannelID: t6, StarterID: carol, Members: []uuid.UUID{carol}}); len(got) != 0 {
		t.Fatalf("signed-out member got notice: %+v", got)
	}
	delete(f.push.signedOut, ben)
	if got := f.send(s, Waiting{ChannelID: t6, StarterID: carol, Members: []uuid.UUID{carol}}); len(got) != 1 || got[0].User != ben {
		t.Fatalf("after signed-out skip, live member must still receive notice: %+v", got)
	}
}

func TestSenderEnforcesCapsAcrossRestartAndZoneChanges(t *testing.T) {
	f, s := newSenderFixture(t)
	ctx := context.Background()
	anna := f.member("anna", "Anna", "user")
	ben := f.member("ben", "Ben", "user")
	cara := f.member("cara", "Cara", "user")

	talks := make([]uuid.UUID, 5)
	for i := range talks {
		talks[i] = f.talk(fmt.Sprintf("talk-%d", i), 0)
		f.bell(ben, talks[i], "Europe/Berlin")
	}
	f.bell(cara, talks[0], "Europe/Berlin")
	// Disable quiet hours on Ben here so exact 12h/16h boundaries are tested alone.
	if _, err := f.p.Exec(ctx, `UPDATE talk_notice_prefs SET quiet_from = 0, quiet_to = 0 WHERE user_id = $1`, ben); err != nil {
		t.Fatal(err)
	}

	// One notice started by Anna reaches BOTH belled members (Ben and Cara).
	if got := f.send(s, Waiting{ChannelID: talks[0], StarterID: anna, Members: []uuid.UUID{anna}}); len(got) != 2 {
		t.Fatalf("want 2 recipients for one notice, got %d", len(got))
	}

	// Simulate a restart: Anna cannot start a second notice in 12 hours, even in another Talk.
	f.now = f.now.Add(6 * time.Hour)
	s = f.newSender()
	if got := f.send(s, Waiting{ChannelID: talks[1], StarterID: anna, Members: []uuid.UUID{anna}}); len(got) != 0 {
		t.Fatalf("starter bypassed 12h cap across restart: %+v", got)
	}

	// Changing time zone and cycling bell off/on does NOT reset Ben's 16h cap on talks[0].
	if err := silenceBell(ctx, f.p, ben, talks[0]); err != nil {
		t.Fatal(err)
	}
	f.bell(ben, talks[0], "America/New_York")
	f.now = f.now.Add(6 * time.Hour) // +12h total (Anna can start again, Ben still <16h on talks[0])
	if got := f.send(s, Waiting{ChannelID: talks[0], StarterID: anna, Members: []uuid.UUID{anna}}); len(got) != 0 {
		t.Fatalf("16h per-Talk cap bypassed by zone change/bell toggle: %+v", got)
	}

	// Four distinct Talks in 16h: talks[0] counted 1; talks[1..3] make 4; talks[4] is refused.
	starters := []uuid.UUID{
		f.member("s1", "S1", "user"),
		f.member("s2", "S2", "user"),
		f.member("s3", "S3", "user"),
		f.member("s4", "S4", "user"),
	}
	for i := 1; i <= 3; i++ {
		if got := f.send(s, Waiting{ChannelID: talks[i], StarterID: starters[i-1], Members: []uuid.UUID{starters[i-1]}}); len(got) != 1 {
			t.Fatalf("talk %d: want 1 notice, got %d", i, len(got))
		}
	}
	if got := f.send(s, Waiting{ChannelID: talks[4], StarterID: starters[3], Members: []uuid.UUID{starters[3]}}); len(got) != 0 {
		t.Fatalf("5th Talk within 16h was not capped: %+v", got)
	}

	// After 16 hours since talks[0], Ben is eligible again.
	f.now = f.now.Add(4*time.Hour + time.Minute) // +16h01m from talks[0]
	if got := f.send(s, Waiting{ChannelID: talks[4], StarterID: starters[3], Members: []uuid.UUID{starters[3]}}); len(got) != 1 {
		t.Fatalf("after 16h window, expected notice: %+v", got)
	}
}

func TestSenderRespectsQuietHoursInMembersTimeZone(t *testing.T) {
	f, s := newSenderFixture(t)
	anna := f.member("anna", "Anna", "user")
	berlin := f.member("berlin", "Berlin", "user")
	la := f.member("la", "LA", "user")
	talk := f.talk("night", 0)
	f.bell(berlin, talk, "Europe/Berlin")
	f.bell(la, talk, "America/Los_Angeles")

	// 22:00 UTC = 23:00 Europe/Berlin (quiet!) and 14:00 America/Los_Angeles (awake!).
	f.now = time.Date(2026, 12, 25, 22, 0, 0, 0, time.UTC)
	got := f.send(s, Waiting{ChannelID: talk, StarterID: anna, Members: []uuid.UUID{anna}})
	if len(got) != 1 || got[0].User != la {
		t.Fatalf("at 23:00 Berlin / 14:00 LA: got %+v, want only LA", got)
	}

	// Unit checks of boundary minutes (overnight, daytime, equal, nil/bad zone).
	tz := "Europe/Berlin"
	bad := "Mars/Olympus"
	at := func(h, m int) time.Time { return time.Date(2026, 12, 25, h, m, 0, 0, time.UTC) }
	if inQuietHours(at(21, 59), 1380, 540, &tz) { // 22:59 Berlin
		t.Error("22:59 Berlin should not be quiet")
	}
	if !inQuietHours(at(22, 0), 1380, 540, &tz) || !inQuietHours(at(7, 59), 1380, 540, &tz) { // 23:00, 08:59 Berlin
		t.Error("23:00 and 08:59 Berlin must be quiet")
	}
	if inQuietHours(at(8, 0), 1380, 540, &tz) { // 09:00 Berlin
		t.Error("09:00 Berlin should not be quiet")
	}
	if !inQuietHours(at(12, 0), 600, 900, &tz) || inQuietHours(at(12, 0), 600, 600, &tz) {
		t.Error("same-day/equal quiet window failed")
	}
	if !inQuietHours(at(12, 0), 1380, 540, nil) || !inQuietHours(at(12, 0), 1380, 540, &bad) {
		t.Error("missing or invalid zone must fail closed")
	}
}

func TestSenderRetriesFullQueueAndReChecksMayTellBeforePush(t *testing.T) {
	f, s := newSenderFixture(t)
	ctx := context.Background()
	anna := f.member("anna", "Anna", "user")
	ben := f.member("ben", "Ben", "user")
	talk := f.talk("busy", 0)
	f.bell(ben, talk, "Europe/Berlin")

	// Queue full: refuses without burning cap, keeps job for retry.
	f.push.queueFull = true
	if got := f.send(s, Waiting{ChannelID: talk, StarterID: anna, Members: []uuid.UUID{anna}}); len(got) != 0 {
		t.Fatalf("full queue sent: %+v", got)
	}
	if len(s.jobs) != 1 {
		t.Fatalf("want 1 pending retry job, got %d", len(s.jobs))
	}

	// Room opens 2 minutes later: retry succeeds with remaining 8m TTL.
	f.push.queueFull = false
	f.now = f.now.Add(2 * time.Minute)
	s.Step(ctx)
	got := f.push.take()
	if len(got) != 1 || got[0].TTL != 8*time.Minute {
		t.Fatalf("retry after 2m: got %+v", got)
	}
	if len(s.jobs) != 0 {
		t.Fatalf("job not cleared after delivery: %d", len(s.jobs))
	}

	// Re-check inside accept: if ViewChannel is revoked right before claim, no push goes out.
	f.now = f.now.Add(17 * time.Hour)
	talk2 := f.talk("revoked-late", 0)
	f.bell(ben, talk2, "Europe/Berlin")
	f.push.beforeAccept = func() { f.denyEveryone(talk2, perm.ViewChannel) }
	if got := f.send(s, Waiting{ChannelID: talk2, StarterID: anna, Members: []uuid.UUID{anna}}); len(got) != 0 {
		t.Fatalf("late revocation still sent: %+v", got)
	}
	f.push.beforeAccept = nil

	// Concurrent claim race inside accept: starter or recipient already claimed -> refused, no push.
	talkRace := f.talk("race-claim", 0)
	f.bell(ben, talkRace, "Europe/Berlin")
	f.push.beforeAccept = func() {
		_, _ = claimRecipient(ctx, f.p, ben, talkRace, &f.now)
	}
	if got := f.send(s, Waiting{ChannelID: talkRace, StarterID: anna, Members: []uuid.UUID{anna}}); len(got) != 0 {
		t.Fatalf("concurrent recipient claim still sent: %+v", got)
	}
	talkRace2 := f.talk("race-starter", 0)
	f.bell(ben, talkRace2, "Europe/Berlin")
	f.push.beforeAccept = func() {
		_, _ = claimStarter(ctx, f.p, anna, &f.now)
	}
	if got := f.send(s, Waiting{ChannelID: talkRace2, StarterID: anna, Members: []uuid.UUID{anna}}); len(got) != 0 {
		t.Fatalf("concurrent starter claim still sent: %+v", got)
	}
	f.push.beforeAccept = nil
	f.now = f.now.Add(24 * time.Hour)

	// Queue stays full past 10m lifetime: job expires cleanly.
	talk3 := f.talk("expired", 0)
	f.bell(ben, talk3, "Europe/Berlin")
	f.push.queueFull = true
	f.send(s, Waiting{ChannelID: talk3, StarterID: anna, Members: []uuid.UUID{anna}})
	f.now = f.now.Add(DefaultNoticeLife)
	s.Step(ctx)
	if len(s.jobs) != 0 {
		t.Fatalf("expired job leaked: %d", len(s.jobs))
	}

	// Run loop retries on its real timer when the queue opens and stops cleanly on cancel.
	runCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	runner := f.member("runner", "Runner", "user")
	if _, err := f.p.Exec(ctx, `UPDATE talk_notice_prefs SET quiet_from = 0, quiet_to = 0 WHERE user_id = $1`, ben); err != nil {
		t.Fatal(err)
	}
	sRun := NewSender(&Sender{
		DB: f.p, Perms: f.perms, Push: f.push,
		VoiceMembers: func(uuid.UUID) []uuid.UUID { return nil },
		InAnyTalk:    func(uuid.UUID) bool { return false },
		RetryEvery:   15 * time.Millisecond,
	})
	go func() { sRun.Run(runCtx); close(done) }()
	talk4 := f.talk("run-loop", 0)
	f.bell(ben, talk4, "Europe/Berlin")
	f.push.mu.Lock()
	f.push.queueFull = true
	f.push.mu.Unlock()
	sRun.Enqueue(runCtx, Waiting{ChannelID: talk4, StarterID: runner, Members: []uuid.UUID{runner}})
	time.Sleep(25 * time.Millisecond)
	f.push.mu.Lock()
	f.push.queueFull = false
	f.push.mu.Unlock()
	deadline := time.Now().Add(3 * time.Second)
	var delivered []push.TalkNotice
	for len(delivered) == 0 && time.Now().Before(deadline) {
		delivered = f.push.take()
		time.Sleep(10 * time.Millisecond)
	}
	if len(delivered) != 1 {
		t.Fatalf("Sender.Run did not deliver after retry: %+v", delivered)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Sender.Run did not exit on cancel")
	}

	// While shut, Enqueue and Step do nothing.
	shut.Store(true)
	defer shut.Store(false)
	s.Enqueue(ctx, Waiting{ChannelID: talk4, StarterID: anna, Members: []uuid.UUID{anna}})
	if next := s.Step(ctx); !next.IsZero() || len(f.push.take()) != 0 {
		t.Fatalf("sender acted while shut: next=%v", next)
	}
}
