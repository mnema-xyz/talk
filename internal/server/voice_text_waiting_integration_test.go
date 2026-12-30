//go:build integration

package server

// What a voice text may wait for: storage, the second run of a file, the lock
// of the queue.

import (
	"context"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/config"
	"github.com/mnema-xyz/talk/v4/internal/media"
	"github.com/mnema-xyz/talk/v4/internal/voicetext"
)

// silentStore gives headers for one object and then nothing, until the reader
// gives up.
type silentStore struct {
	media.Store
	key atomic.Value
}

type silentBody struct{ ctx context.Context }

func (b silentBody) Read([]byte) (int, error) { <-b.ctx.Done(); return 0, b.ctx.Err() }
func (silentBody) Close() error               { return nil }

func (s *silentStore) GetObjectFrom(ctx context.Context, key string, offset int64) (io.ReadCloser, error) {
	if key == s.key.Load() {
		return silentBody{ctx}, nil
	}
	return s.Store.GetObjectFrom(ctx, key, offset)
}

func (a *app) storageKey(file uuid.UUID) (key string) {
	a.t.Helper()
	if err := a.db.QueryRow(context.Background(), `SELECT s3_key FROM media WHERE id = $1`, file).Scan(&key); err != nil {
		a.t.Fatal(err)
	}
	return key
}

// appWithSilentStore is a textApp whose storage can fall silent for one file.
func appWithSilentStore(t *testing.T, timing voicetext.Timing) (textApp, *silentStore) {
	t.Helper()
	t.Cleanup(core.SetVoiceMessagesForTests(true))
	p := newStandIn(t)
	store := &silentStore{}
	a := newAppWithDeps(t, false, func(c *config.Config) { c.TranscribeURL, c.TranscribeToken = p.URL, programToken },
		func(d *Deps) { d.VoiceText, store.Store, d.Store = timing, d.Store, store })
	admin := a.seedAdmin()
	return textApp{app: a, program: p, admin: admin, channel: a.createChannel(admin, "general", "text")}, store
}

func TestASilentStorageDoesNotStopTheQueue(t *testing.T) {
	timing := quick
	timing.Read = 200 * time.Millisecond
	a, store := appWithSilentStore(t, timing)
	stuck := a.voiceFile(a.admin, a.channel)
	next := a.voiceFile(a.admin, a.channel)
	store.key.Store(a.storageKey(stuck))
	a.admin.text(stuck)
	a.admin.text(next)
	a.settles(next, "done")
	if row := a.textRow(stuck); row.state == "done" || row.tries > 1 {
		t.Errorf("row %+v", row)
	}
}

// The hour until "later" bounds one job too, while others keep succeeding.
func TestAJobThatNeverRunsIsDroppedWhileOthersSucceed(t *testing.T) {
	timing := quick
	timing.Read, timing.GiveUp = 20*time.Millisecond, 500*time.Millisecond
	a, store := appWithSilentStore(t, timing)
	stuck := a.voiceFile(a.admin, a.channel)
	store.key.Store(a.storageKey(stuck))
	a.admin.text(stuck)
	for began := time.Now(); a.textRow(stuck).state != ""; {
		if time.Since(began) > 4*time.Second {
			t.Fatalf("still there: %+v", a.textRow(stuck))
		}
		file := a.voiceFile(a.admin, a.channel)
		a.admin.text(file)
		a.settles(file, "done")
		time.Sleep(100 * time.Millisecond)
	}
	until(t, "the event", func() bool {
		for _, e := range a.voiceTextEvents() {
			if e.MediaID == stuck {
				return e.State == "later"
			}
		}
		return false
	})
}

func TestTheSecondRunWaitsAndOthersDoNot(t *testing.T) {
	timing := quick
	timing.Retry = time.Second
	a := newTextApp(t, false, "", timing)
	var times [3]atomic.Int64
	a.program.does(func(n int, w http.ResponseWriter, r *http.Request) {
		times[min(n, 3)-1].Store(time.Now().UnixNano())
		if n == 1 {
			die(n, w, r)
			return
		}
		say("done")(n, w, r)
	})
	first := a.voiceFile(a.admin, a.channel)
	second := a.voiceFile(a.admin, a.channel)
	a.admin.text(first)
	until(t, "the first run", func() bool { return a.program.calls() == 1 })
	a.admin.text(second)
	a.settles(second, "done")
	if row := a.textRow(first); row.state != "waiting" || row.tries != 1 {
		t.Fatalf("the failed file while the other ran: %+v", row)
	}
	a.settles(first, "done")
	if gap := time.Duration(times[2].Load() - times[0].Load()); gap < timing.Retry {
		t.Errorf("second run after %s", gap)
	}
}

// A server that was stopped hard during the first run waits as well.
func TestTheSecondRunWaitsAfterAHardStopToo(t *testing.T) {
	timing := quick
	timing.Retry = time.Hour
	a := newTextApp(t, false, "", timing)
	file := a.voiceFile(a.admin, a.channel)
	a.router.Close()
	if _, err := a.db.Exec(context.Background(), `INSERT INTO voice_texts (media_id, state, tries, asked_by)
		VALUES ($1, 'running', 1, $2)`, file, a.admin.user.ID); err != nil {
		t.Fatal(err)
	}
	a.comeBack()
	until(t, "put back", func() bool { return a.textRow(file).state == "waiting" })
	time.Sleep(200 * time.Millisecond)
	if a.program.calls() != 0 {
		t.Fatal("the second run did not wait")
	}
}

// An address that takes connections and speaks no TLS is badly set up.
func TestAProgramAtAnAddressWithoutTLSCostsNoRun(t *testing.T) {
	t.Cleanup(core.SetVoiceMessagesForTests(true))
	plain := newStandIn(t)
	timing := quick
	timing.GiveUp = 300 * time.Millisecond
	a := newTextApp(t, false, "https://"+strings.TrimPrefix(plain.URL, "http://"), timing)
	file := a.voiceFile(a.admin, a.channel)
	a.admin.text(file)
	until(t, "given up without a text for ever", func() bool { return a.textRow(file).state == "" })
}

// An outage that ended with an empty queue does not count for the next one.
func TestAnOldOutageDoesNotCountForTheNext(t *testing.T) {
	timing := quick
	timing.GiveUp = 500 * time.Millisecond
	a := newTextApp(t, false, "", timing)
	a.program.does(fail(http.StatusServiceUnavailable))
	old := a.voiceFile(a.admin, a.channel)
	a.admin.text(old)
	until(t, "the outage", func() bool { return a.program.calls() > 0 })
	wantStatus(t, "removal", a.admin.delete(textURL(old)), http.StatusNoContent)
	time.Sleep(timing.GiveUp + 200*time.Millisecond)

	var failed atomic.Bool
	a.program.does(func(n int, w http.ResponseWriter, r *http.Request) {
		if failed.CompareAndSwap(false, true) {
			fail(http.StatusServiceUnavailable)(n, w, r)
			return
		}
		say("after one hiccup")(n, w, r)
	})
	file := a.voiceFile(a.admin, a.channel)
	a.admin.text(file)
	a.settles(file, "done")
}

// A removal between storing a text and telling it: the text is not told.
func TestATextRemovedBeforeItWasToldIsNotTold(t *testing.T) {
	a := newTextApp(t, false, "", quick)
	if _, err := a.db.Exec(context.Background(), `
		CREATE FUNCTION test_remove_at_once() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			UPDATE voice_texts SET state = 'removed', text = NULL WHERE media_id = NEW.media_id;
			RETURN NULL;
		END $$;
		CREATE TRIGGER test_remove_at_once AFTER UPDATE OF state ON voice_texts
			FOR EACH ROW WHEN (NEW.state = 'done') EXECUTE FUNCTION test_remove_at_once()`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := a.db.Exec(context.Background(), `DROP FUNCTION test_remove_at_once() CASCADE`); err != nil {
			t.Error(err)
		}
	})
	file := a.voiceFile(a.admin, a.channel)
	a.admin.text(file)
	a.settles(file, "removed")
	time.Sleep(200 * time.Millisecond)
	if events := a.voiceTextEvents(); len(events) != 0 {
		t.Fatalf("told: %+v", events)
	}
}

func TestAHeldQueueLockKeepsNobodyWaitingLong(t *testing.T) {
	a := newTextApp(t, false, "", quick)
	made := a.voiceFile(a.admin, a.channel)
	removed := a.voiceFile(a.admin, a.channel)
	fresh := a.voiceFile(a.admin, a.channel)
	a.admin.text(made)
	a.settles(made, "done")
	wantStatus(t, "removal", a.admin.delete(textURL(removed)), http.StatusNoContent)

	ctx := context.Background()
	holder, err := a.db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	release := time.AfterFunc(8*time.Second, func() { _ = holder.Rollback(ctx) })
	t.Cleanup(func() {
		if release.Stop() {
			_ = holder.Rollback(ctx)
		}
	})
	if _, err := holder.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('mnema.voice_texts', 0))`); err != nil {
		t.Fatal(err)
	}

	if status, answer := a.admin.text(made); status != http.StatusOK || answer.State != "done" {
		t.Errorf("a text that is there: %d %+v", status, answer)
	}
	wantStatus(t, "removed already", a.admin.delete(textURL(removed)), http.StatusNoContent)
	res := a.admin.post(textURL(fresh), nil)
	if res.status != http.StatusServiceUnavailable || !strings.Contains(string(res.body), "try again") {
		t.Errorf("a new ask: %d %s", res.status, res.body)
	}
}
