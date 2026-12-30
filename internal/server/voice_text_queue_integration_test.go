//go:build integration

package server

// How the queue of voice texts treats a program that fails, is busy or is
// gone, and a server that stops.

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/config"
	"github.com/mnema-xyz/talk/v4/internal/media"
)

func TestAProgramThatDoesNotFinishGetsTwoRunsAndNoMore(t *testing.T) {
	for name, tc := range map[string]struct {
		answer func(int, http.ResponseWriter, *http.Request)
		calls  int
	}{
		"killed":       {die, 2},
		"silent":       {func(_ int, _ http.ResponseWriter, r *http.Request) { <-r.Context().Done() }, 2},
		"too slow":     {fail(http.StatusGatewayTimeout), 2},
		"nothing said": {fail(http.StatusUnprocessableEntity), 1},
		"too large":    {fail(http.StatusRequestEntityTooLarge), 1},
		"empty text":   {say(" \n "), 1},
		// Zero-width space, word joiner, Hangul filler, variation selector.
		"only invisible signs": {say("\u200b \u2060\u3164\ufe0f"), 1},
	} {
		t.Run(name, func(t *testing.T) {
			timing := quick
			timing.Job = 300 * time.Millisecond
			a := newTextApp(t, false, "", timing)
			a.program.does(tc.answer)
			file := a.voiceFile(a.admin, a.channel)
			a.admin.text(file)
			row := a.settles(file, "none")
			if row.tries != tc.calls || row.asked || row.text != "" || a.program.calls() != tc.calls {
				t.Fatalf("row %+v after %d calls, want %d", row, a.program.calls(), tc.calls)
			}
			if status, answer := a.admin.text(file); status != http.StatusOK || answer.State != "none" || a.program.calls() != tc.calls {
				t.Fatalf("asking again: %d %+v, %d calls", status, answer, a.program.calls())
			}
			until(t, "the event", func() bool { return len(a.voiceTextEvents()) == 1 })
			if e := a.voiceTextEvents()[0]; e.State != "none" || e.Text != "" {
				t.Fatalf("event %+v", e)
			}
		})
	}
}

func TestAProgramThatCannotWorkCostsNoRun(t *testing.T) {
	for name, broken := range map[string]func(int, http.ResponseWriter, *http.Request){
		"busy":            fail(http.StatusServiceUnavailable),
		"another token":   fail(http.StatusUnauthorized),
		"another address": fail(http.StatusNotFound),
		"out of memory":   fail(http.StatusInsufficientStorage),
		"model failed":    fail(http.StatusBadGateway),
		"not JSON":        func(_ int, w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("<html>")) },
		"endless": func(_ int, w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte(`{"text":"` + strings.Repeat("a", 1<<20) + `"}`))
		},
	} {
		t.Run(name, func(t *testing.T) {
			a := newTextApp(t, false, "", quick)
			a.program.does(func(n int, w http.ResponseWriter, r *http.Request) {
				if n <= 5 {
					broken(n, w, r)
					return
				}
				say("at last")(n, w, r)
			})
			file := a.voiceFile(a.admin, a.channel)
			a.admin.text(file)
			if row := a.settles(file, "done"); row.tries != 1 || row.text != "at last" {
				t.Fatalf("row %+v after %d calls", row, a.program.calls())
			}
		})
	}
}

// closedAddress is one nothing listens on.
func closedAddress(t *testing.T) string {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := l.Addr().String()
	_ = l.Close()
	return "http://" + address
}

func TestAMissingProgramCostsNoRunAndTheQueueIsGivenUpInTheEnd(t *testing.T) {
	timing := quick
	timing.GiveUp = 500 * time.Millisecond
	a := newTextApp(t, false, closedAddress(t), timing)
	file := a.voiceFile(a.admin, a.channel)
	began := time.Now()
	a.admin.text(file)
	until(t, "the job is dropped", func() bool { return a.textRow(file).state == "" })
	if waited := time.Since(began); waited < timing.GiveUp {
		t.Errorf("given up after %s already", waited)
	}
	until(t, "the event", func() bool { return len(a.voiceTextEvents()) == 1 })
	if e := a.voiceTextEvents()[0]; e.State != "later" || e.MediaID != file {
		t.Fatalf("event %+v", e)
	}
	if status, answer := a.admin.text(file); status != http.StatusAccepted || answer.State != "waiting" {
		t.Fatalf("asking again: %d %+v", status, answer)
	}
	if row := a.textRow(file); row.tries > 1 {
		t.Errorf("a program that is not there used runs: %+v", row)
	}
}

// failingStore cannot read one object, though it is there.
type failingStore struct {
	media.Store
	key atomic.Value
}

func (s *failingStore) GetObjectFrom(ctx context.Context, key string, offset int64) (io.ReadCloser, error) {
	if key == s.key.Load() {
		return nil, errors.New("storage says no")
	}
	return s.Store.GetObjectFrom(ctx, key, offset)
}

func TestAJobThatCannotRunDoesNotHoldUpTheOthers(t *testing.T) {
	t.Cleanup(core.SetVoiceMessagesForTests(true))
	p := newStandIn(t)
	store := &failingStore{}
	a := newAppWithDeps(t, false, func(c *config.Config) { c.TranscribeURL, c.TranscribeToken = p.URL, programToken },
		func(d *Deps) { d.VoiceText, store.Store, d.Store = quick, d.Store, store })
	admin := a.seedAdmin()
	w := textApp{app: a, program: p, admin: admin, channel: a.createChannel(admin, "general", "text")}
	stuck := w.voiceFile(admin, w.channel)
	next := w.voiceFile(admin, w.channel)
	var key string
	if err := a.db.QueryRow(context.Background(), `SELECT s3_key FROM media WHERE id = $1`, stuck).Scan(&key); err != nil {
		t.Fatal(err)
	}
	store.key.Store(key)
	admin.text(stuck)
	admin.text(next)
	w.settles(next, "done")
	if row := w.textRow(stuck); row.state == "done" || row.tries > 1 {
		t.Errorf("row %+v", row)
	}
}

// A file that is gone from storage has no text.
func TestAFileMissingFromStorageHasNoText(t *testing.T) {
	a := newTextApp(t, false, "", quick)
	file := a.voiceFile(a.admin, a.channel)
	var key string
	if err := a.db.QueryRow(context.Background(), `SELECT s3_key FROM media WHERE id = $1`, file).Scan(&key); err != nil {
		t.Fatal(err)
	}
	if err := a.store.Delete(context.Background(), key); err != nil {
		t.Fatal(err)
	}
	a.admin.text(file)
	a.settles(file, "none")
	if a.program.calls() != 0 {
		t.Error("the program was asked without a file")
	}
}

func TestTheQueueGoesOnAfterARestart(t *testing.T) {
	a := newTextApp(t, false, "", quick)
	answer, started, release := held(t, "after the restart")
	a.program.does(answer)
	first := a.voiceFile(a.admin, a.channel)
	second := a.voiceFile(a.admin, a.channel)
	a.admin.text(first)
	<-started
	a.admin.text(second)

	a.comeBack()
	<-started
	if row := a.textRow(first); row.tries > 1 {
		t.Errorf("a stop cost a run: %+v", row)
	}
	release()
	a.settles(first, "done")
	a.settles(second, "done")

	// A server that was stopped hard leaves "running": one run is used.
	third := a.voiceFile(a.admin, a.channel)
	fourth := a.voiceFile(a.admin, a.channel)
	a.router.voiceText.Wait(0)
	a.router.Close()
	if _, err := a.db.Exec(context.Background(), `INSERT INTO voice_texts (media_id, state, tries, asked_by)
		VALUES ($1, 'running', 1, $3), ($2, 'running', 2, $3)`, third, fourth, a.admin.user.ID); err != nil {
		t.Fatal(err)
	}
	a.comeBack()
	if row := a.settles(third, "done"); row.tries != 2 {
		t.Errorf("third: %+v", row)
	}
	if row := a.settles(fourth, "none"); row.asked || row.text != "" {
		t.Errorf("fourth: %+v", row)
	}
}
