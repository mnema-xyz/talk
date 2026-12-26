//go:build integration

package ws

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/testutil"
)

func TestVoiceTimeWritesAreDebouncedAndFlushedOnClose(t *testing.T) {
	p := testutil.DB(t)
	u := wsFixtureUser(t, p)
	h := NewHub(p, nil, nil, nil, openPerms())
	total := func() int64 {
		var n int64
		if err := p.QueryRow(context.Background(), `SELECT voice_seconds FROM users WHERE id=$1`, u.ID).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	ch := uuid.New()
	h.addVoiceTime(u.ID, ch, 3*time.Second, seatPublic) // the first write is immediate
	if total() != 3 {
		t.Fatalf("total = %d, want 3", total())
	}
	h.addVoiceTime(u.ID, ch, 4*time.Second, seatPublic) // inside the window: held back
	h.addVoiceTime(u.ID, ch, 5*time.Second, seatPublic)
	if total() != 3 {
		t.Fatalf("total = %d after held stays, want 3", total())
	}
	h.Close() // flushes what is held
	if total() != 12 {
		t.Fatalf("total = %d after close, want 12", total())
	}
}

func TestVoiceTimeFlushWritesWhatIsHeld(t *testing.T) {
	p := testutil.DB(t)
	u := wsFixtureUser(t, p)
	h := NewHub(p, nil, nil, nil, openPerms())
	h.addVoiceTime(u.ID, uuid.New(), time.Second, seatPublic)
	h.addVoiceTime(u.ID, uuid.New(), 2*time.Second, seatPublic)
	h.flushVoiceTime(u.ID)
	var n int64
	if err := p.QueryRow(context.Background(), `SELECT voice_seconds FROM users WHERE id=$1`, u.ID).Scan(&n); err != nil || n != 3 {
		t.Fatalf("total = %d, %v", n, err)
	}
	h.flushVoiceTime(u.ID) // nothing left: no write
	h.flushVoiceTime(uuid.New())
}

// Held time of one Talk is never announced as part of another Talk's stay.
func TestVoiceTimeIsAnnouncedOnlyToTheTalkItWasSpentIn(t *testing.T) {
	p := testutil.DB(t)
	u := wsFixtureUser(t, p)
	h := NewHub(p, nil, nil, nil, openPerms())
	type seen struct {
		ch    uuid.UUID
		total int64
	}
	var got []seen
	h.Tap = func(ch uuid.UUID, ev events.Event) {
		eventType, payload := ev.EventName(), ev
		if eventType != "user_stats" {
			return
		}
		got = append(got, seen{ch, payload.(wire.UserStats).VoiceSeconds})
	}
	hidden, visible := uuid.New(), uuid.New()
	h.addVoiceTime(u.ID, hidden, 3*time.Second, seatPublic)  // written at once
	h.addVoiceTime(u.ID, hidden, 4*time.Second, seatPublic)  // held back
	h.addVoiceTime(u.ID, visible, 5*time.Second, seatPublic) // another Talk: the held 4 s go out first, to the hidden Talk
	h.addVoiceTime(u.ID, visible, 6*time.Second, seatPublic) // held back in the visible Talk
	h.flushVoiceTime(u.ID)
	want := []seen{{hidden, 3}, {hidden, 7}, {visible, 18}}
	if len(got) != len(want) {
		t.Fatalf("announcements = %+v, want %+v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("announcement %d = %+v, want %+v", i, got[i], want[i])
		}
	}
}

// A stay still in progress when the hub closes is banked: the connections'
// own clean-up no longer gets to it.
func TestHubCloseBanksVoiceStaysInProgress(t *testing.T) {
	p := testutil.DB(t)
	u := wsFixtureUser(t, p)
	h := NewHub(p, nil, nil, nil, openPerms())
	ch := uuid.New()
	h.mu.Lock()
	h.voiceSince[voiceKey{u.ID, ch}] = time.Now().Add(-90 * time.Second)
	h.mu.Unlock()
	h.Close()
	var n int64
	if err := p.QueryRow(context.Background(), `SELECT voice_seconds FROM users WHERE id=$1`, u.ID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n < 90 || n > 100 {
		t.Fatalf("voice_seconds = %d after close, want about 90", n)
	}
	h.mu.RLock()
	left := len(h.voiceSince)
	h.mu.RUnlock()
	if left != 0 {
		t.Fatalf("%d stays still tracked after close", left)
	}
}

// A failed write must not lose the held seconds: they are written by the next
// flush.
func TestVoiceTimeSurvivesAFailedWrite(t *testing.T) {
	p := testutil.DB(t)
	u := wsFixtureUser(t, p)
	h := NewHub(p, nil, nil, nil, openPerms())
	ch := uuid.New()
	h.addVoiceTime(u.ID, ch, 3*time.Second, seatPublic) // written at once
	h.addVoiceTime(u.ID, ch, 4*time.Second, seatPublic) // held back

	ctx := context.Background()
	if _, err := p.Exec(ctx, `CREATE FUNCTION fail_voice_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'write refused'; END $$`); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Exec(ctx, `CREATE TRIGGER fail_voice_write BEFORE UPDATE OF voice_seconds ON users FOR EACH ROW EXECUTE FUNCTION fail_voice_write()`); err != nil {
		t.Fatal(err)
	}
	h.flushVoiceTime(u.ID)
	if _, err := p.Exec(ctx, `DROP TRIGGER fail_voice_write ON users`); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Exec(ctx, `DROP FUNCTION fail_voice_write()`); err != nil {
		t.Fatal(err)
	}

	h.vtimes.mu.Lock()
	held := h.vtimes.m[u.ID].secs
	h.vtimes.mu.Unlock()
	if held != 4 {
		t.Fatalf("held = %d after a failed write, want 4", held)
	}

	h.flushVoiceTime(u.ID)
	var n int64
	if err := p.QueryRow(context.Background(), `SELECT voice_seconds FROM users WHERE id=$1`, u.ID).Scan(&n); err != nil || n != 7 {
		t.Fatalf("total = %d, %v; want 7", n, err)
	}
}

func TestVoiceTimeEntryIsDroppedOnceIdle(t *testing.T) {
	p := testutil.DB(t)
	u := wsFixtureUser(t, p)
	h := NewHub(p, nil, nil, nil, openPerms())
	h.addVoiceTime(u.ID, uuid.New(), 3*time.Second, seatPublic)
	h.pruneWhenIdle(u.ID)
	h.vtimes.mu.Lock()
	idle := h.vtimes.m[u.ID].idle
	h.vtimes.mu.Unlock()
	if idle == nil {
		t.Fatal("no idle timer after a write")
	}
}

// The public talk time counts only stays in Talks everyone can see: time in a
// Talk some members cannot see adds to the private total alone (and announces
// nothing), time in a conversation's call to neither.
func TestPublicVoiceTimeCountsOnlyTalksEveryoneCanSee(t *testing.T) {
	p := testutil.DB(t)
	u := wsFixtureUser(t, p)
	ctx := context.Background()
	announced := 0
	totals := func() (private, public int64) {
		t.Helper()
		if err := p.QueryRow(ctx, `SELECT voice_seconds, public_voice_seconds FROM users WHERE id = $1`, u.ID).Scan(&private, &public); err != nil {
			t.Fatal(err)
		}
		return private, public
	}
	for _, tc := range []struct {
		name                    string
		class                   seatClass
		wantPrivate, wantPublic int64
		wantAnnounced           int
	}{
		{"a Talk hidden from some members", seatLimited, 5, 0, 0},
		{"the call of a conversation", seatPrivate, 5, 0, 0},
		{"a Talk everyone can see", seatPublic, 12, 7, 1},
	} {
		h := NewHub(p, nil, nil, nil, openPerms())
		h.Tap = func(_ uuid.UUID, ev events.Event) {
			eventType, payload := ev.EventName(), ev
			if eventType == "user_stats" {
				announced++
				if got := payload.(wire.UserStats).VoiceSeconds; got != 7 {
					t.Errorf("%s: announced total %d, want the public total 7", tc.name, got)
				}
			}
		}
		secs := 5 * time.Second
		if tc.class == seatPublic {
			secs = 7 * time.Second
		}
		h.addVoiceTime(u.ID, uuid.New(), secs, tc.class)
		h.flushVoiceTime(u.ID)
		if private, public := totals(); private != tc.wantPrivate || public != tc.wantPublic {
			t.Errorf("%s: private %d public %d, want private %d public %d", tc.name, private, public, tc.wantPrivate, tc.wantPublic)
		}
		if announced != tc.wantAnnounced {
			t.Errorf("%s: %d announcements, want %d", tc.name, announced, tc.wantAnnounced)
		}
		h.Close()
	}
}

// Who hears about a new total follows the two switches: everybody who can see
// the Talk, the member alone while they hide it, nobody while the community
// shows none. The time itself is counted all the same.
func TestVoiceTimeIsAnnouncedOnlyToWhoMaySeeIt(t *testing.T) {
	p := testutil.DB(t)
	ctx := context.Background()
	t.Cleanup(func() {
		_, _ = p.Exec(context.Background(), `UPDATE instance_settings SET activity_stats_enabled = TRUE`)
	})
	for _, tc := range []struct {
		name              string
		community, hidden bool
		self, other       int
	}{
		{"shown", true, false, 1, 1},
		{"hidden by the member", true, true, 1, 0},
		{"off for the community", false, false, 0, 0},
	} {
		u, other := wsFixtureUser(t, p), wsFixtureUser(t, p)
		if _, err := p.Exec(ctx, `UPDATE instance_settings SET activity_stats_enabled = $1`, tc.community); err != nil {
			t.Fatal(err)
		}
		if _, err := p.Exec(ctx, `UPDATE users SET activity_hidden = $2 WHERE id = $1`, u.ID, tc.hidden); err != nil {
			t.Fatal(err)
		}
		h := NewHub(p, nil, nil, nil, openPerms())
		mine, theirs := testClient(h, u), testClient(h, other)
		h.addVoiceTime(u.ID, openChannel(), 5*time.Second, seatPublic)
		if got := len(sentEvents(t, mine, "user_stats")); got != tc.self {
			t.Errorf("%s: the member got %d events, want %d", tc.name, got, tc.self)
		}
		if got := len(sentEvents(t, theirs, "user_stats")); got != tc.other {
			t.Errorf("%s: another member got %d events, want %d", tc.name, got, tc.other)
		}
		var n int64
		if err := p.QueryRow(ctx, `SELECT public_voice_seconds FROM users WHERE id = $1`, u.ID).Scan(&n); err != nil || n != 5 {
			t.Errorf("%s: %d seconds counted (%v), want 5", tc.name, n, err)
		}
	}
}
