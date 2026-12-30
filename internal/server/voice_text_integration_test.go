//go:build integration

package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/config"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/media"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/voicefile"
	"github.com/mnema-xyz/talk/v4/internal/voicetext"
)

const programToken = "stand-in-token-stand-in-token-0123"

// standIn takes the place of cmd/transcriber: it checks the token and answers
// what the test says for the n-th file it gets (1 for the first).
type standIn struct {
	*httptest.Server
	mu     sync.Mutex
	files  [][]byte
	answer func(n int, w http.ResponseWriter, r *http.Request)
}

func newStandIn(t *testing.T) *standIn {
	p := &standIn{answer: say("hello from the recording")}
	p.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/transcribe" || r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer "+programToken {
			t.Errorf("the program was asked %s %s with %q", r.Method, r.URL.Path, r.Header.Get("Authorization"))
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		data, _ := io.ReadAll(r.Body)
		p.mu.Lock()
		p.files = append(p.files, data)
		n, answer := len(p.files), p.answer
		p.mu.Unlock()
		answer(n, w, r)
	}))
	t.Cleanup(p.Close)
	return p
}

func (p *standIn) does(answer func(n int, w http.ResponseWriter, r *http.Request)) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.answer = answer
}

func (p *standIn) calls() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.files)
}

func say(text string) func(int, http.ResponseWriter, *http.Request) {
	return func(_ int, w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]string{"text": text})
	}
}

func fail(status int) func(int, http.ResponseWriter, *http.Request) {
	return func(_ int, w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		_, _ = w.Write([]byte(`{"error":"x"}`))
	}
}

// die ends the connection without an answer, as a killed program does.
func die(_ int, w http.ResponseWriter, _ *http.Request) {
	conn, _, err := http.NewResponseController(w).Hijack()
	if err == nil {
		_ = conn.Close()
	}
}

// held blocks every job until the test lets it go, then answers with text.
func held(t *testing.T, text string) (answer func(int, http.ResponseWriter, *http.Request), started chan struct{}, release func()) {
	started = make(chan struct{}, 64)
	gate := make(chan struct{})
	release = sync.OnceFunc(func() { close(gate) })
	t.Cleanup(release)
	return func(n int, w http.ResponseWriter, r *http.Request) {
		started <- struct{}{}
		select {
		case <-gate:
			say(text)(n, w, r)
		case <-r.Context().Done():
		}
	}, started, release
}

// The worker is woken by the one who asks: an empty queue is not polled here.
func TestAskingStartsTheWorkAtOnce(t *testing.T) {
	timing := quick
	timing.Idle = time.Hour
	a := newTextApp(t, false, "", timing)
	for range 2 {
		file := a.voiceFile(a.admin, a.channel)
		time.Sleep(100 * time.Millisecond) // the worker has found the queue empty
		a.admin.text(file)
		a.settles(file, "done")
	}
}

// A member who keeps asking cannot shorten the wait after a failure.
func TestAskingDoesNotHurryAProgramThatIsBusy(t *testing.T) {
	timing := quick
	timing.Pause, timing.MaxPause = time.Hour, time.Hour
	a := newTextApp(t, false, "", timing)
	a.program.does(fail(http.StatusServiceUnavailable))
	first := a.voiceFile(a.admin, a.channel)
	a.admin.text(first)
	until(t, "the first try", func() bool { return a.program.calls() == 1 && a.textRow(first).state == "waiting" })
	for range 3 {
		a.admin.text(a.voiceFile(a.admin, a.channel))
		a.admin.text(first)
		time.Sleep(50 * time.Millisecond)
	}
	if a.program.calls() != 1 {
		t.Fatalf("%d calls while the worker should wait", a.program.calls())
	}
}

// The sound and the token go to the configured address and nowhere else.
func TestARedirectOfTheProgramIsNotFollowed(t *testing.T) {
	var reached atomic.Int32
	elsewhere := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached.Add(1) }))
	t.Cleanup(elsewhere.Close)
	a := newTextApp(t, false, "", quick)
	a.program.does(func(_ int, w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, elsewhere.URL, http.StatusTemporaryRedirect)
	})
	file := a.voiceFile(a.admin, a.channel)
	a.admin.text(file)
	a.settles(file, "none")
	if reached.Load() != 0 {
		t.Fatal("the redirect was followed")
	}
}

var quick = voicetext.Timing{Job: 5 * time.Second, Pause: 5 * time.Millisecond, MaxPause: 20 * time.Millisecond, GiveUp: time.Hour, Idle: 50 * time.Millisecond}

type textApp struct {
	*app
	program *standIn
	admin   *client
	channel uuid.UUID
}

func newTextApp(t *testing.T, withHub bool, url string, timing voicetext.Timing) textApp {
	t.Helper()
	t.Cleanup(core.SetVoiceMessagesForTests(true))
	p := newStandIn(t)
	if url == "" {
		url = p.URL
	}
	a := newAppWithDeps(t, withHub, func(c *config.Config) {
		c.TranscribeURL, c.TranscribeToken = url, programToken
	}, func(d *Deps) { d.VoiceText = timing })
	admin := a.seedAdmin()
	return textApp{app: a, program: p, admin: admin, channel: a.createChannel(admin, "general", "text")}
}

// voiceFile sends a voice message and returns the id of its file.
func (a textApp) voiceFile(c *client, channel uuid.UUID) uuid.UUID {
	a.t.Helper()
	res := c.voice(channel, recording(a.t))
	wantStatus(a.t, "voice message", res, http.StatusCreated)
	var msg core.Message
	res.decode(a.t, &msg)
	return msg.Attachments[0].ID
}

func textURL(file uuid.UUID) string { return "/api/media/" + file.String() + "/voice-text" }

func (c *client) text(file uuid.UUID) (int, voicetext.Answer) {
	c.a.t.Helper()
	res := c.post(textURL(file), nil)
	var a voicetext.Answer
	_ = json.Unmarshal(res.body, &a)
	return res.status, a
}

// row is what voice_texts holds of a file; state "" means no row.
type textRow struct {
	state string
	tries int
	text  string
	asked bool
}

func (a *app) textRow(file uuid.UUID) (r textRow) {
	a.t.Helper()
	err := a.db.QueryRow(context.Background(), `SELECT state, tries, COALESCE(text, ''), asked_by IS NOT NULL
		FROM voice_texts WHERE media_id = $1`, file).Scan(&r.state, &r.tries, &r.text, &r.asked)
	if err != nil && err.Error() != "no rows in result set" {
		a.t.Fatal(err)
	}
	return r
}

func until(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for deadline := time.Now().Add(20 * time.Second); !ok(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("never: %s", what)
		}
	}
}

func (a textApp) settles(file uuid.UUID, state string) textRow {
	a.t.Helper()
	until(a.t, "state "+state, func() bool { return a.textRow(file).state == state })
	return a.textRow(file)
}

// voiceTextEvents are the voice_text events published so far.
func (a *app) voiceTextEvents() (out []wire.VoiceText) {
	for _, e := range a.events.Snapshot() {
		if v, ok := e.Payload.(wire.VoiceText); ok {
			if e.ChannelID != v.ChannelID || e.Recipients != nil {
				a.t.Fatalf("voice_text went past the viewers of the channel: %+v", e)
			}
			out = append(out, v)
		}
	}
	return out
}

func TestTheTextOfAVoiceMessageIsMadeOnceAndToldToTheChannel(t *testing.T) {
	a := newTextApp(t, false, "", quick)
	alice := a.register(a.admin, "alice")
	bob := a.register(a.admin, "bob")
	file := a.voiceFile(alice, a.channel)

	status, answer := bob.text(file)
	if status != http.StatusAccepted || answer.State != "waiting" {
		t.Fatalf("asking: %d %+v", status, answer)
	}
	row := a.settles(file, "done")
	if row.text != "hello from the recording" || row.asked || row.tries != 1 {
		t.Fatalf("row %+v", row)
	}
	want, _ := voicefile.Repack(recording(t))
	if !bytes.Equal(a.program.files[0], want) {
		t.Fatalf("the program got %d bytes, not the stored file", len(a.program.files[0]))
	}
	until(t, "the event", func() bool { return len(a.voiceTextEvents()) == 1 })
	event := a.voiceTextEvents()[0]
	if event.State != "done" || event.Text != row.text || event.MediaID != file || event.ChannelID != a.channel || event.MessageID == uuid.Nil {
		t.Fatalf("event %+v", event)
	}
	status, answer = alice.text(file)
	if status != http.StatusOK || answer.State != "done" || answer.Text != row.text || a.program.calls() != 1 {
		t.Fatalf("the next reader: %d %+v after %d calls", status, answer, a.program.calls())
	}
	list := alice.get("/api/channels/" + a.channel.String() + "/messages")
	if strings.Contains(string(list.body), row.text) {
		t.Errorf("the message list carries the text: %s", list.body)
	}
}

func TestVoiceTextExistsOnlyWithTheProgramAndVoiceMessages(t *testing.T) {
	a := newTextApp(t, false, "", quick)
	features := func(a *app) []string {
		var h Health
		a.anon().get("/api/health").decode(t, &h)
		return h.Features
	}
	if !slices.Contains(features(a.app), "messages.voice_text") {
		t.Error("set up and on, but not listed")
	}
	for name, setup := range map[string]struct {
		voice bool
		url   string
		token string
	}{
		"no program":    {voice: true},
		"a short token": {voice: true, url: a.program.URL, token: "short"},
		"no address":    {voice: true, url: "transcriber:8080", token: programToken},
		"voice shut":    {url: a.program.URL, token: programToken},
	} {
		core.SetVoiceMessagesForTests(setup.voice)
		off := newAppWithConfig(t, func(c *config.Config) { c.TranscribeURL, c.TranscribeToken = setup.url, setup.token })
		admin := off.seedAdmin()
		if slices.Contains(features(off), "messages.voice_text") {
			t.Errorf("%s: listed", name)
		}
		for _, method := range []string{http.MethodPost, http.MethodDelete} {
			got := admin.do(method, textURL(uuid.New()), nil, nil)
			want := admin.do(method, "/api/media/"+uuid.NewString()+"/nothing-here", nil, nil)
			if got.status != want.status || string(got.body) != string(want.body) {
				t.Errorf("%s: %s answers %d %s, an unknown page %d %s", name, method, got.status, got.body, want.status, want.body)
			}
		}
	}
}

func TestOnlyWhoSeesTheMessageAsksForItsText(t *testing.T) {
	a := newTextApp(t, false, "", quick)
	alice := a.register(a.admin, "alice")
	bob := a.register(a.admin, "bob")
	eve := a.register(a.admin, "eve")
	file := a.voiceFile(alice, a.channel)
	secret := a.createChannel(a.admin, "secret", "text")
	hidden := a.voiceFile(a.admin, secret)
	wantStatus(t, "hide", putOverwrites(a.admin, "channels", secret, overwrite("role", everyoneID(t, a.admin), 0, perm.ViewChannel)), http.StatusNoContent)
	dm := bob.post("/api/dms", map[string]any{"user_ids": []uuid.UUID{alice.user.ID}})
	var conversation struct{ ID uuid.UUID }
	dm.decode(t, &conversation)
	private := a.voiceFile(bob, conversation.ID)
	picture := alice.uploadParts("/api/channels/"+a.channel.String()+"/upload", pngFile(0))
	var msg core.Message
	picture.decode(t, &msg)

	refused := func(who string, c *client, id uuid.UUID, status int) {
		t.Helper()
		for _, method := range []string{http.MethodPost, http.MethodDelete} {
			res := c.do(method, textURL(id), nil, nil)
			if res.status != status {
				t.Errorf("%s %s: %d %s, want %d", who, method, res.status, res.body, status)
			}
		}
	}
	refused("a hidden channel", eve, hidden, http.StatusNotFound)
	refused("somebody else's conversation", eve, private, http.StatusNotFound)
	refused("a picture", eve, msg.Attachments[0].ID, http.StatusNotFound)
	refused("no such file", eve, uuid.New(), http.StatusNotFound)
	refused("anonymous", a.anon(), file, http.StatusUnauthorized)
	defer perm.OpenGuestsForTests(perm.GuestsOpen{Talk: true, Chat: true, Post: true, Hidden: true})()
	guest := a.newGuest(a.admin)
	for _, cookie := range []string{"mnema_guest", "mnema_session"} {
		res := a.anon().do(http.MethodPost, textURL(file), nil, map[string]string{"Cookie": cookie + "=" + a.sessionToken(guest)})
		if res.status != http.StatusUnauthorized && res.status != http.StatusForbidden {
			t.Errorf("a guest with %s: %d %s", cookie, res.status, res.body)
		}
	}
	wantStatus(t, "bot token", a.anon().do(http.MethodPost, textURL(file), nil, map[string]string{"Authorization": "Bot abc.def"}), http.StatusUnauthorized)
	var rows int
	if err := a.db.QueryRow(context.Background(), `SELECT COUNT(*) FROM voice_texts`).Scan(&rows); err != nil || rows != 0 || a.program.calls() != 0 {
		t.Fatalf("refused requests left %d rows and %d calls, %v", rows, a.program.calls(), err)
	}
	status, _ := alice.text(private)
	if status != http.StatusAccepted {
		t.Errorf("a member of the conversation: %d", status)
	}
}

func TestAMemberWaitsForTwoTextsAndAllForTwenty(t *testing.T) {
	a := newTextApp(t, false, "", quick)
	answer, _, _ := held(t, "words")
	a.program.does(answer)
	members := append(a.members(a.admin, 10), a.admin)
	var files []uuid.UUID
	for range 31 {
		files = append(files, a.voiceFile(a.admin, a.channel))
	}
	greedy := members[0]
	var got []int
	for _, f := range files[:10] {
		status, _ := greedy.text(f)
		got = append(got, status)
	}
	if !slices.Equal(got, []int{202, 202, 429, 429, 429, 429, 429, 429, 429, 429}) {
		t.Fatalf("a member who asks for everything: %v", got)
	}
	if status, again := greedy.text(files[0]); status != http.StatusAccepted || again.State != "waiting" {
		t.Errorf("asking again for a waiting one: %d %+v", status, again)
	}

	// Ten others ask at the same moment for two each: 18 places are left.
	status := make(chan int, 20)
	start := make(chan struct{})
	for i, m := range members[1:] {
		for _, f := range files[10+2*i : 12+2*i] {
			go func() {
				<-start
				res := m.post(textURL(f), nil)
				status <- res.status
			}()
		}
	}
	close(start)
	count := map[int]int{}
	for range 20 {
		count[<-status]++
	}
	var waiting int
	if err := a.db.QueryRow(context.Background(), `SELECT COUNT(*) FROM voice_texts WHERE state IN ('waiting','running')`).Scan(&waiting); err != nil {
		t.Fatal(err)
	}
	if waiting != 20 || count[202] != 18 || count[429] != 2 {
		t.Fatalf("%d waiting, answers %v; want 20 waiting, 18 taken, 2 refused", waiting, count)
	}
}

func TestAProgramThatDoesNotAnswerGetsTwoRunsAndNoMore(t *testing.T) {
	for name, tc := range map[string]struct {
		answer func(int, http.ResponseWriter, *http.Request)
		calls  int
	}{
		"killed":        {die, 2},
		"silent":        {func(_ int, _ http.ResponseWriter, r *http.Request) { <-r.Context().Done() }, 2},
		"too slow":      {fail(http.StatusGatewayTimeout), 2},
		"out of memory": {fail(http.StatusInsufficientStorage), 2},
		"model failed":  {fail(http.StatusBadGateway), 2},
		"not JSON":      {func(_ int, w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("<html>")) }, 2},
		"endless": {func(_ int, w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte(`{"text":"` + strings.Repeat("a", 1<<20) + `"}`))
		}, 2},
		"nothing said": {fail(http.StatusUnprocessableEntity), 1},
		"too large":    {fail(http.StatusRequestEntityTooLarge), 1},
		"empty text":   {say(" \n "), 1},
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

func TestABusyProgramCostsNoRun(t *testing.T) {
	for name, status := range map[string]int{"busy": http.StatusServiceUnavailable, "another token": http.StatusUnauthorized, "another address": http.StatusNotFound} {
		t.Run(name, func(t *testing.T) {
			a := newTextApp(t, false, "", quick)
			a.program.does(func(n int, w http.ResponseWriter, r *http.Request) {
				if n <= 5 {
					fail(status)(n, w, r)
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

func TestNothingIsStoredForWhatWentWhileTheProgramRan(t *testing.T) {
	for name, went := range map[string]func(a textApp, author *client, file uuid.UUID, message uuid.UUID){
		"the file was removed": func(a textApp, _ *client, file, _ uuid.UUID) {
			wantStatus(a.t, "remove", a.admin.delete("/api/admin/media/"+file.String()), http.StatusNoContent)
		},
		"the message was deleted": func(a textApp, author *client, _, message uuid.UUID) {
			wantStatus(a.t, "delete", author.delete("/api/channels/"+a.channel.String()+"/messages/"+message.String()), http.StatusNoContent)
		},
		"the account was erased": func(a textApp, author *client, _, _ uuid.UUID) {
			wantStatus(a.t, "erase", a.deleteAccount(author, memberPassword, ""), http.StatusNoContent)
		},
		"the message ended": func(a textApp, _ *client, _, message uuid.UUID) { a.endLifetime(message) },
		"the author removed the text": func(a textApp, author *client, file, _ uuid.UUID) {
			wantStatus(a.t, "remove text", author.delete(textURL(file)), http.StatusNoContent)
		},
	} {
		t.Run(name, func(t *testing.T) {
			t.Cleanup(core.SetVoiceMessagesForTests(true))
			a := newTextApp(t, false, "", quick)
			answer, started, release := held(t, "too late")
			a.program.does(answer)
			author := a.register(a.admin, "author")
			asker := a.register(a.admin, "asker")
			sent := author.uploadParts(voiceURL(a.channel), append(voiceParts(recording(t), voicePeaks), field("lifetime_seconds", "600"))...)
			wantStatus(t, "voice message with a lifetime", sent, http.StatusCreated)
			var msg core.Message
			sent.decode(t, &msg)
			file := msg.Attachments[0].ID
			next := a.voiceFile(a.admin, a.channel)
			var message uuid.UUID
			if err := a.db.QueryRow(context.Background(), `SELECT message_id FROM media WHERE id = $1`, file).Scan(&message); err != nil {
				t.Fatal(err)
			}
			asker.text(file)
			<-started
			went(a, author, file, message)
			asker.text(next)
			release()
			a.settles(next, "done")
			row := a.textRow(file)
			if row.text != "" || row.state == "done" || row.state == "running" || row.state == "waiting" {
				t.Fatalf("row %+v", row)
			}
			for _, e := range a.voiceTextEvents() {
				if e.MediaID == file && e.Text != "" {
					t.Fatalf("told: %+v", e)
				}
			}
		})
	}
}

func TestTheAskersErasureLeavesTheTextOfSomebodyElse(t *testing.T) {
	a := newTextApp(t, false, "", quick)
	answer, started, release := held(t, "words")
	a.program.does(answer)
	asker := a.register(a.admin, "asker")
	file := a.voiceFile(a.admin, a.channel)
	asker.text(file)
	<-started
	wantStatus(t, "erase", a.deleteAccount(asker, memberPassword, ""), http.StatusNoContent)
	if row := a.textRow(file); row.asked {
		t.Errorf("still named: %+v", row)
	}
	release()
	if row := a.settles(file, "done"); row.text != "words" || row.asked {
		t.Fatalf("row %+v", row)
	}
}

func TestARemovedFileTakesItsTextWithIt(t *testing.T) {
	a := newTextApp(t, false, "", quick)
	file := a.voiceFile(a.admin, a.channel)
	a.admin.text(file)
	a.settles(file, "done")
	wantStatus(t, "remove", a.admin.delete("/api/admin/media/"+file.String()), http.StatusNoContent)
	if row := a.textRow(file); row.state != "" {
		t.Fatalf("the text stays: %+v", row)
	}
	if status, _ := a.admin.text(file); status != http.StatusGone {
		t.Errorf("asking for a removed file: %d", status)
	}
}

func TestAnAutomaticallyRemovedFileTakesItsTextWithIt(t *testing.T) {
	a := newTextApp(t, false, "", quick)
	file := a.voiceFile(a.admin, a.channel)
	a.admin.text(file)
	a.settles(file, "done")
	// What auto-delete of attachments and the retention of media write.
	if _, err := a.db.Exec(context.Background(), `UPDATE media SET is_deleted = TRUE WHERE id = ANY($1)`, []uuid.UUID{file}); err != nil {
		t.Fatal(err)
	}
	if row := a.textRow(file); row.state != "" {
		t.Fatalf("the text stays: %+v", row)
	}
}

func TestTheAuthorRemovesATextForEver(t *testing.T) {
	a := newTextApp(t, false, "", quick)
	author := a.register(a.admin, "author")
	other := a.register(a.admin, "other")
	made := a.voiceFile(author, a.channel)
	never := a.voiceFile(author, a.channel)
	other.text(made)
	a.settles(made, "done")
	wantStatus(t, "somebody else", other.delete(textURL(made)), http.StatusForbidden)
	wantStatus(t, "the Owner", a.admin.delete(textURL(made)), http.StatusForbidden)
	for _, file := range []uuid.UUID{made, never} {
		wantStatus(t, "the author", author.delete(textURL(file)), http.StatusNoContent)
		wantStatus(t, "twice", author.delete(textURL(file)), http.StatusNoContent)
		if status, answer := other.text(file); status != http.StatusOK || answer.State != "none" || answer.Text != "" {
			t.Errorf("asking after the removal: %d %+v", status, answer)
		}
		if row := a.textRow(file); row.state != "removed" || row.text != "" || row.asked {
			t.Errorf("row %+v", row)
		}
	}
	if a.program.calls() != 1 {
		t.Errorf("%d calls", a.program.calls())
	}
	told := 0
	for _, e := range a.voiceTextEvents() {
		if e.MediaID == made && e.State == "none" {
			told++
		}
	}
	if told != 1 {
		t.Errorf("open pages were told %d times that the text is gone, want once", told)
	}
}

func TestAutomodOnlyHidesATextItWouldRefuse(t *testing.T) {
	a := newTextApp(t, false, "", quick)
	a.program.does(say("this has a Zebra\u0000 in\u202e it"))
	alice := a.register(a.admin, "alice")
	var blockRule struct{ ID uuid.UUID }
	for i, rule := range []map[string]any{
		{"kind": "words", "name": "no zebras", "enabled": true, "action": "block", "config": map[string]any{"words": []string{"zebra"}}, "timeout_seconds": 600},
		{"kind": "words", "name": "flag it", "enabled": true, "action": "flag", "config": map[string]any{"words": []string{"this"}}},
	} {
		made := a.admin.post("/api/admin/automod/rules", rule)
		wantStatus(t, "rule", made, http.StatusCreated)
		if i == 0 {
			made.decode(t, &blockRule)
		}
	}
	count := func() (n int) {
		t.Helper()
		if err := a.db.QueryRow(context.Background(), `SELECT (SELECT COUNT(*) FROM message_reports)
			+ (SELECT COUNT(*) FROM users WHERE timeout_until IS NOT NULL)`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	blocked := a.voiceFile(alice, a.channel)
	before := len(a.events.Snapshot())
	alice.text(blocked)
	if row := a.settles(blocked, "none"); row.text != "" {
		t.Fatalf("row %+v", row)
	}
	until(t, "the event", func() bool { return len(a.voiceTextEvents()) == 1 })
	if got := len(a.events.Snapshot()) - before; got != 1 || count() != 0 {
		t.Errorf("asking automod had consequences: %d events, %d rows", got, count())
	}
	if _, answer := a.admin.text(blocked); answer.State != "none" {
		t.Errorf("answer %+v", answer)
	}

	// The same words where the rule does not hold: an administrator's, and a
	// conversation. A flagging rule hides nothing and flags nothing.
	exempt := a.voiceFile(a.admin, a.channel)
	dm := alice.post("/api/dms", map[string]any{"user_ids": []uuid.UUID{a.admin.user.ID}})
	var conversation struct{ ID uuid.UUID }
	dm.decode(t, &conversation)
	private := a.voiceFile(alice, conversation.ID)
	for _, file := range []uuid.UUID{exempt, private} {
		a.admin.text(file)
		if row := a.settles(file, "done"); row.text != "this has a Zebra in it" {
			t.Errorf("stored %q", row.text)
		}
	}
	// A rule that only flags hides nothing from a member in a channel either.
	wantStatus(t, "no block rule", a.admin.delete("/api/admin/automod/rules/"+blockRule.ID.String()), http.StatusNoContent)
	flagged := a.voiceFile(alice, a.channel)
	a.admin.text(flagged)
	a.settles(flagged, "done")
	if count() != 0 {
		t.Errorf("%d rows of consequences", count())
	}
}

func TestAVoiceTextIsInItsAuthorsExport(t *testing.T) {
	a := newTextApp(t, false, "", quick)
	author := a.register(a.admin, "author")
	file := a.voiceFile(author, a.channel)
	a.admin.text(file)
	a.settles(file, "done")
	core.SetVoiceMessagesForTests(false) // theirs also while switched off
	wantStatus(t, "request", a.requestExport(author, memberPassword, ""), http.StatusAccepted)
	a.waitForExport(author)
	res := author.get("/api/users/me/export/download")
	if uploads := unzipAll(t, res.body)["uploads.json"]; !strings.Contains(uploads, `"voice_text": "hello from the recording"`) &&
		!strings.Contains(uploads, `"voice_text":"hello from the recording"`) {
		t.Fatalf("uploads.json: %s", uploads)
	}
}

func TestNoSoundAndNoTextReachesALog(t *testing.T) {
	logs := &lockedBuffer{}
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(old) })
	a := newTextApp(t, false, "", quick)
	const secret = "SECRETWORDS"
	// Every way an answer can go wrong while it carries words or the sound.
	a.program.does(func(n int, w http.ResponseWriter, r *http.Request) {
		switch n {
		case 1:
			_, _ = w.Write([]byte(secret + " is not JSON"))
		case 2:
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte(`{"error":"` + secret + `"}`))
		default:
			say(secret)(n, w, r)
		}
	})
	broken := a.voiceFile(a.admin, a.channel)
	a.admin.text(broken)
	a.settles(broken, "none")
	good := a.voiceFile(a.admin, a.channel)
	a.admin.text(good)
	a.settles(good, "done")
	a.router.Close()
	out := logs.String()
	if !strings.Contains(out, "voice text") {
		t.Fatalf("the failures were not logged at all: %s", out)
	}
	sound := a.program.files[0]
	for _, leak := range []string{secret, "OpusHead", "ftyp", base64.StdEncoding.EncodeToString(sound[:24]), string(sound[:12])} {
		if strings.Contains(out, leak) {
			t.Errorf("a log holds %q", leak)
		}
	}
}
