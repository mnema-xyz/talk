//go:build integration

package server

import (
	"context"
	"maps"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

// Ways to a hidden total without a notice, or to a notice that is wrong, tried
// by an independent reviewer of the activity totals.

func (w *activityWorld) sql(t *testing.T, q string, args ...any) {
	t.Helper()
	if _, err := w.a.db.Exec(context.Background(), q, args...); err != nil {
		t.Fatal(err)
	}
}

// answersAbout is everything the server says about alice to one viewer: status,
// headers and body of her profile and of the member list.
func (w *activityWorld) answersAbout(viewer *client) map[string]string {
	out := map[string]string{}
	for _, path := range []string{"/api/users/" + w.alice.user.ID.String(), "/api/members"} {
		res := viewer.get(path)
		headers := maps.Clone(res.header)
		headers.Del("Date")
		headers.Del("X-Request-Id")
		var b strings.Builder
		_ = headers.Write(&b)
		out[path] = http.StatusText(res.status) + "\n" + b.String() + "\n" + string(res.body)
	}
	return out
}

// Nobody can tell who hides: alice with numbers she hides and alice with none
// at all get the same answers, byte for byte, whoever asks. The size of the
// hidden numbers makes no difference either.
func TestHidingLooksExactlyLikeHavingNoneYet(t *testing.T) {
	w := newActivityWorld(t, false)
	viewers := map[string]*client{"a member": w.bob, "a moderator": w.mods, "an Administrator": w.admin, "the Owner": w.owner}
	totals := func(voice, messages int64) {
		w.sql(t, `UPDATE users SET public_voice_seconds = $2, message_count = $3 WHERE id = $1`, w.alice.user.ID, voice, messages)
	}
	totals(0, 0)
	none := map[string]map[string]string{}
	for who, c := range viewers {
		none[who] = w.answersAbout(c)
	}
	w.hide(t, true)
	for _, hidden := range [][2]int64{{0, 0}, {7, 1}, {0, 5}, {987_654_321, 123_456_789}} {
		totals(hidden[0], hidden[1])
		for who, c := range viewers {
			for path, got := range w.answersAbout(c) {
				if want := none[who][path]; got != want {
					t.Errorf("%s can tell from %s that alice hides %v:\nnone yet: %s\nhidden:   %s", who, path, hidden, want, got)
				}
			}
		}
	}
	if list, profile := w.seen(t, w.alice, w.alice); list != "987654321/123456789" || profile != list {
		t.Fatalf("alice herself sees %s and %s: nothing was hidden, the test proves nothing", list, profile)
	}
}

// The commit itself fails: the totals were read by then, and must not go out.
func TestACommitThatFailsGivesNoTotals(t *testing.T) {
	w := newActivityWorld(t, true)
	w.hide(t, true)
	w.sql(t, `CREATE FUNCTION refuse_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'commit refused'; END $$`)
	t.Cleanup(func() { _, _ = w.a.db.Exec(context.Background(), `DROP FUNCTION refuse_commit() CASCADE`) })
	w.sql(t, `CREATE CONSTRAINT TRIGGER refuse_late AFTER INSERT ON system_notices DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_commit()`)
	alice := w.alice.dialLiveWS(w.a.origin())
	res := w.look(w.owner, w.alice)
	wantStatus(t, "commit refused", res, http.StatusInternalServerError)
	if strings.Contains(string(res.body), "voice_seconds") || strings.Contains(string(res.body), "message_count") {
		t.Errorf("totals without a notice: %s", res.body)
	}
	w.untold(t, "commit refused")
	// The next look works; the event it causes is the first one alice gets.
	w.sql(t, `DROP TRIGGER refuse_late ON system_notices`)
	if _, ok := alice.expect("system_notices_changed", 200*time.Millisecond); ok {
		t.Error("alice was told of a notice that was not stored")
	}
	wantStatus(t, "commit possible again", w.look(w.owner, w.alice), http.StatusOK)
}

// stuckLook starts a look that cannot get past the lock tx holds, and returns
// once the server is in it: a second look is then refused as busy.
func (w *activityWorld) stuckLook(t *testing.T, ctx context.Context, done chan<- int) {
	t.Helper()
	go func() {
		req, _ := http.NewRequestWithContext(ctx, http.MethodPost, w.a.origin()+"/api/admin/users/"+w.alice.user.ID.String()+"/activity-view", nil)
		req.Header.Set("Origin", w.a.origin())
		res, err := w.owner.http.Do(req)
		if err != nil {
			done <- 0
			return
		}
		_ = res.Body.Close()
		done <- res.StatusCode
	}()
	waitFor(t, "the look to reach the lock", func() bool {
		return w.a.countRows(`SELECT COUNT(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`) > 0
	})
}

// lockNotices keeps the notice table locked until the returned func.
func (w *activityWorld) lockNotices(t *testing.T) (unlock func()) {
	t.Helper()
	ctx := context.Background()
	tx, err := w.a.db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `LOCK TABLE system_notices IN ACCESS EXCLUSIVE MODE`); err != nil {
		t.Fatal(err)
	}
	var once sync.Once
	unlock = func() { once.Do(func() { _ = tx.Rollback(ctx) }) }
	t.Cleanup(unlock)
	return unlock
}

// The Owner gives up while the database is slow: neither totals nor a notice.
func TestAnOwnerWhoLeavesEarlyGetsNothingAndTellsNobody(t *testing.T) {
	w := newActivityWorld(t, false)
	w.hide(t, true)
	wantStatus(t, "bob hides", w.bob.put("/api/users/me/privacy", map[string]any{"hide_activity": true}), http.StatusOK)
	unlock := w.lockNotices(t)
	ctx, leave := context.WithCancel(context.Background())
	done := make(chan int, 1)
	w.stuckLook(t, ctx, done)
	leave()
	if status := <-done; status != 0 {
		t.Fatalf("answered %d while the notice could not be written", status)
	}
	unlock()
	// One look at a time: once another one is answered, the first is over.
	waitFor(t, "the abandoned look to end", func() bool { return w.look(w.owner, w.bob).status == http.StatusOK })
	if got := noticesOf(t, w.alice); len(got.Items) != 0 {
		t.Fatalf("alice was told of a look that gave no totals: %+v", got)
	}
}

// One look is on its way and stuck. Any number of further ones is refused at
// once and holds no database connection, so everybody else is served: nothing
// here waits for the lock, which is released only afterwards.
func TestLooksThatWaitDoNotKeepOthersWaiting(t *testing.T) {
	w := newActivityWorld(t, false)
	w.hide(t, true)
	unlock := w.lockNotices(t)
	done := make(chan int, 1)
	w.stuckLook(t, context.Background(), done)
	statuses := make([]int, 60)
	var wg sync.WaitGroup
	for i := range statuses {
		wg.Go(func() { statuses[i] = w.look(w.owner, w.alice).status })
	}
	for range 20 {
		wantStatus(t, "another member, looks under way", w.bob.get("/api/users/me/privacy"), http.StatusOK)
	}
	wg.Wait()
	for i, s := range statuses {
		if s != http.StatusTooManyRequests {
			t.Errorf("look %d beside the one under way: %d, want 429", i, s)
		}
	}
	if busy := w.look(w.owner, w.alice); busy.header.Get("Retry-After") != "1" {
		t.Errorf("Retry-After %q, want 1", busy.header.Get("Retry-After"))
	}
	unlock()
	if status := <-done; status != http.StatusOK {
		t.Fatalf("the look under way ended with %d", status)
	}
	if got := noticesOf(t, w.alice); len(got.Items) != 1 || got.Items[0].Count != 1 {
		t.Fatalf("refused looks were counted: %+v", got)
	}
}

// The case that stopped the server for 30 seconds: 60 looks at once while a
// call is open in a conversation. Another member asks all the while and never
// waits longer than a second (or ten times what the machine needs without the
// looks, should that be more).
func TestManyLooksDuringACallLeaveTheServerFree(t *testing.T) {
	f := newCallFixture(t)
	f.start(t)
	alice, carol, owner := f.dmFixture.alice, f.dmFixture.carol, f.dmFixture.admin
	wantStatus(t, "hide", alice.put("/api/users/me/privacy", map[string]any{"hide_activity": true}), http.StatusOK)
	ask := func() time.Duration {
		start := time.Now()
		wantStatus(t, "another member", carol.get("/api/users/me/privacy"), http.StatusOK)
		return time.Since(start)
	}
	var before, longest time.Duration
	for range 10 {
		before = max(before, ask())
	}
	statuses := make([]int, 60)
	var looks sync.WaitGroup
	for i := range statuses {
		looks.Go(func() {
			statuses[i] = owner.post("/api/admin/users/"+alice.user.ID.String()+"/activity-view", nil).status
		})
	}
	over := make(chan struct{})
	go func() { looks.Wait(); close(over) }()
	for asking := true; asking; {
		select {
		case <-over:
			asking = false
		default:
			longest = max(longest, ask())
		}
	}
	got := map[int]int{}
	for _, s := range statuses {
		got[s]++
	}
	t.Logf("60 looks: %v; another member waited at most %v, before the looks %v", got, longest, before)
	if got[http.StatusOK] < 1 || got[http.StatusOK] > 10 || got[http.StatusOK]+got[http.StatusTooManyRequests] != len(statuses) {
		t.Errorf("answers %v, want one to ten looks and 429 for the rest", got)
	}
	if limit := max(time.Second, 10*before); longest > limit {
		t.Errorf("another member waited %v, want at most %v", longest, limit)
	}
}

// Every look is pushed to the member's devices, and to nobody else's.
func TestALookIsPushedToTheMemberAlone(t *testing.T) {
	fake := newFakePushService(t)
	a := newAppWithDeps(t, true, nil, func(d *Deps) { d.PushClient = fake })
	owner := a.seedAdmin()
	w := &activityWorld{a: a, owner: owner, alice: a.register(owner, "alice"), bob: a.register(owner, "bobby")}
	for path, c := range map[string]*client{"/alice-phone": w.alice, "/bob-phone": w.bob, "/owner-phone": owner} {
		wantStatus(t, path, c.post("/api/push/subscriptions", subscription(t, path)), http.StatusCreated)
	}
	w.hide(t, true)
	for n := 1; n <= 2; n++ {
		wantStatus(t, "look", w.look(owner, w.alice), http.StatusOK)
		waitFor(t, "the push of the look", func() bool { return len(fake.received()) == n })
	}
	for _, path := range fake.received() {
		if path != "/alice-phone" {
			t.Errorf("pushed to %s", path)
		}
	}
}
