//go:build integration

package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/config"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/media"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/voicefile"
)

var voicePeaks = base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0, 200}, 32))

func recording(t *testing.T) []byte {
	t.Helper()
	b, err := os.ReadFile("../voicefile/testdata/chromium.webm")
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// voiceApp is an app with messages.voice on: the flag is read when the router
// is built and by every answer after it.
func voiceApp(t *testing.T, adjust func(*config.Config)) (*app, *client, uuid.UUID) {
	t.Helper()
	t.Cleanup(core.SetVoiceMessagesForTests(true))
	a := newAppWithConfig(t, adjust)
	admin := a.seedAdmin()
	return a, admin, a.createChannel(admin, "general", "text")
}

func voiceURL(ch uuid.UUID) string { return "/api/channels/" + ch.String() + "/voice-messages" }

func voiceParts(data []byte, peaks string) []formPart {
	return []formPart{field("peaks", peaks), {name: "file", filename: "x.webm", contentType: "audio/webm", data: data}}
}

func (c *client) voice(ch uuid.UUID, data []byte) response {
	c.a.t.Helper()
	return c.uploadParts(voiceURL(ch), voiceParts(data, voicePeaks)...)
}

func (a *app) requireNothingStored() {
	a.t.Helper()
	var n int
	if err := a.db.QueryRow(context.Background(), `SELECT (SELECT COUNT(*) FROM media) + (SELECT COUNT(*) FROM messages)`).Scan(&n); err != nil {
		a.t.Fatal(err)
	}
	if n != 0 {
		a.t.Fatalf("%d rows were stored by refused requests", n)
	}
}

func TestAVoiceMessageIsStoredRepackedAndFound(t *testing.T) {
	a, admin, ch := voiceApp(t, nil)
	alice := a.register(admin, "alice")
	res := alice.voice(ch, recording(t))
	wantStatus(t, "voice message", res, http.StatusCreated)
	var msg core.Message
	res.decode(t, &msg)
	if len(msg.Attachments) != 1 {
		t.Fatalf("attachments: %s", res.body)
	}
	att := msg.Attachments[0]
	if att.OriginalFilename != "voice.mp4" || att.MimeType != "audio/mp4" || att.VoiceMS == nil || *att.VoiceMS <= 0 ||
		base64.StdEncoding.EncodeToString(att.VoicePeaks) != voicePeaks || att.IsVoice {
		t.Fatalf("attachment: %s", res.body)
	}
	stored := alice.get(att.URL)
	wantStatus(t, "play", stored, http.StatusOK)
	want, err := voicefile.Repack(recording(t))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(stored.body, want) {
		t.Fatalf("the served file is not the repacked one (%d bytes, want %d)", len(stored.body), len(want))
	}
	other := alice.uploadParts("/api/channels/"+ch.String()+"/upload", pngFile(0))
	wantStatus(t, "another file", other, http.StatusCreated)
	var picture core.Message
	other.decode(t, &picture)
	r := alice.get("/api/search?has=voice")
	if strings.Contains(string(r.body), picture.ID.String()) {
		t.Errorf("has:voice found a picture: %s", r.body)
	}
	for has, found := range map[string]bool{"voice": true, "file": true, "video": false} {
		r := alice.get("/api/search?has=" + has)
		wantStatus(t, "search "+has, r, http.StatusOK)
		if strings.Contains(string(r.body), msg.ID.String()) != found {
			t.Errorf("has:%s found=%v, want %v: %s", has, !found, found, r.body)
		}
	}
}

func TestShutVoiceMessagesLookLikeNothing(t *testing.T) {
	a, admin, ch := voiceApp(t, nil)
	alice := a.register(admin, "alice")
	wantStatus(t, "voice message while on", alice.voice(ch, recording(t)), http.StatusCreated)

	core.SetVoiceMessagesForTests(false)
	list := alice.get("/api/channels/" + ch.String() + "/messages")
	wantStatus(t, "list", list, http.StatusOK)
	if strings.Contains(string(list.body), "voice_") || strings.Contains(string(list.body), "is_voice") {
		t.Fatalf("a shut flag still says voice: %s", list.body)
	}
	wantStatus(t, "has:voice", alice.get("/api/search?has=voice"), http.StatusBadRequest)
	wantStatus(t, "request", a.requestExport(alice, memberPassword, ""), http.StatusAccepted)
	a.waitForExport(alice)
	export := alice.get("/api/users/me/export/download")
	wantStatus(t, "export", export, http.StatusOK)
	if uploads := unzipAll(t, export.body)["uploads.json"]; !strings.Contains(uploads, "voice.mp4") || strings.Contains(uploads, "voice_") {
		t.Fatalf("a shut flag in the export: %s", uploads)
	}

	off := newApp(t, false)
	admin = off.seedAdmin()
	ch = off.createChannel(admin, "general", "text")
	unknown := "/api/channels/" + ch.String() + "/nothing-here"
	for who, c := range map[string]*client{"member": off.register(admin, "bob"), "anonymous": off.anon()} {
		for _, method := range []string{http.MethodPost, http.MethodGet, http.MethodDelete} {
			got := c.do(method, voiceURL(ch), nil, nil)
			want := c.do(method, unknown, nil, nil)
			if got.status != want.status || string(got.body) != string(want.body) {
				t.Errorf("%s %s: %d %s, an unknown page: %d %s", who, method, got.status, got.body, want.status, want.body)
			}
		}
	}
}

func TestVoiceRefusesWhatIsNotARecording(t *testing.T) {
	a, admin, ch := voiceApp(t, nil)
	alice := a.register(admin, "alice")
	good := recording(t)
	mp4, err := voicefile.Repack(good)
	if err != nil {
		t.Fatal(err)
	}
	file := func(data []byte) []formPart { return voiceParts(data, voicePeaks) }
	peaks := func(n int) []formPart { return voiceParts(good, base64.StdEncoding.EncodeToString(make([]byte, n))) }
	for name, tc := range map[string]struct {
		parts  []formPart
		status int
	}{
		"text":        {file([]byte("<script>alert(1)</script>")), http.StatusUnsupportedMediaType},
		"cut off":     {file(good[:40]), http.StatusUnsupportedMediaType},
		"an mp4":      {file(mp4), http.StatusUnsupportedMediaType},
		"too large":   {file(make([]byte, voicefile.MaxBytes+1)), http.StatusRequestEntityTooLarge},
		"empty":       {file(nil), http.StatusBadRequest},
		"no file":     {[]formPart{field("peaks", voicePeaks)}, http.StatusBadRequest},
		"63 peaks":    {peaks(63), http.StatusBadRequest},
		"65 peaks":    {peaks(65), http.StatusBadRequest},
		"no peaks":    {voiceParts(good, ""), http.StatusBadRequest},
		"not base64":  {voiceParts(good, strings.Repeat("%", 88)), http.StatusBadRequest},
		"with a text": {append(file(good), field("content", "hi")), http.StatusBadRequest},
	} {
		wantStatus(t, name, alice.uploadParts(voiceURL(ch), tc.parts...), tc.status)
	}
	a.requireNothingStored()
}

func TestOnlyAMemberSendsAVoiceMessage(t *testing.T) {
	a, admin, ch := voiceApp(t, nil)
	wantStatus(t, "anonymous", a.anon().voice(ch, recording(t)), http.StatusUnauthorized)
	bot := a.anon().do(http.MethodPost, voiceURL(ch), nil, map[string]string{"Authorization": "Bot abc.def"})
	wantStatus(t, "bot token", bot, http.StatusUnauthorized)
	defer perm.OpenGuestsForTests(perm.GuestsOpen{Talk: true, Chat: true, Post: true, Hidden: true})()
	guest := a.newGuest(admin)
	for _, cookie := range []string{"mnema_guest", "mnema_session"} {
		res := a.anon().do(http.MethodPost, voiceURL(ch), nil, map[string]string{"Cookie": cookie + "=" + a.sessionToken(guest)})
		if res.status != http.StatusUnauthorized && res.status != http.StatusForbidden {
			t.Fatalf("a guest with %s: %d %s", cookie, res.status, res.body)
		}
	}
	a.requireNothingStored()
}

func TestVoiceMessagesKeepTheRulesOfFiles(t *testing.T) {
	a, admin, ch := voiceApp(t, func(c *config.Config) { c.UploadQuotaMBPerDay = 1 })
	alice := a.register(admin, "alice")
	everyone := everyoneID(t, admin)
	ctx := context.Background()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := a.db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	refused := func(what string, status int) {
		t.Helper()
		wantStatus(t, what, alice.voice(ch, recording(t)), status)
	}

	wantStatus(t, "deny attach", putOverwrites(admin, "channels", ch, overwrite("role", everyone, 0, perm.AttachFiles)), http.StatusNoContent)
	// Refused before the body is looked at.
	wantStatus(t, "no right, empty body", alice.post(voiceURL(ch), nil), http.StatusForbidden)
	refused("no Attach files", http.StatusForbidden)
	wantStatus(t, "allow again", putOverwrites(admin, "channels", ch), http.StatusNoContent)

	timeout := "/api/admin/users/" + alice.user.ID.String() + "/timeout"
	wantStatus(t, "timeout", admin.post(timeout, map[string]any{"duration_seconds": 600, "reason": "x"}), http.StatusOK)
	refused("in timeout", http.StatusForbidden)
	wantStatus(t, "lift", admin.delete(timeout), http.StatusNoContent)

	wantStatus(t, "waits", putRaid(t, admin, 0, 60, 0, 0), http.StatusOK)
	refused("new member", http.StatusForbidden)
	wantStatus(t, "no waits", putRaid(t, admin, 0, 0, 0, 0), http.StatusOK)

	rule := admin.post("/api/admin/automod/rules", map[string]any{"kind": "new_account", "name": "n", "enabled": true, "action": "block",
		"config": map[string]any{"max_age_seconds": 600, "restrict": "attachments"}})
	wantStatus(t, "rule", rule, http.StatusCreated)
	refused("automod", http.StatusBadRequest)
	var made struct{ ID uuid.UUID }
	rule.decode(t, &made)
	wantStatus(t, "no rule", admin.delete("/api/admin/automod/rules/"+made.ID.String()), http.StatusNoContent)

	exec(`INSERT INTO upload_usage (user_id, bytes) VALUES ($1, 1048576)`, alice.user.ID)
	refused("quota used up", http.StatusTooManyRequests)
	exec(`DELETE FROM upload_usage`)

	var stored int
	if err := a.db.QueryRow(ctx, `SELECT COUNT(*) FROM media`).Scan(&stored); err != nil || stored != 0 {
		t.Fatalf("stored %d, %v", stored, err)
	}
	wantStatus(t, "slow mode", admin.patch("/api/admin/channels/"+ch.String(), map[string]any{"slow_mode_seconds": 600}), http.StatusOK)
	wantStatus(t, "first", alice.voice(ch, recording(t)), http.StatusCreated)
	refused("in slow mode", http.StatusTooManyRequests)
	var booked int
	if err := a.db.QueryRow(ctx, `SELECT COUNT(*) FROM upload_usage`).Scan(&booked); err != nil || booked != 1 {
		t.Fatalf("uploads booked %d, %v", booked, err)
	}
}

// A right lost while the client is still sending is refused before a repack
// place is taken.
func TestARightLostWhileSendingIsRefused(t *testing.T) {
	a, admin, ch := voiceApp(t, nil)
	alice := a.register(admin, "alice")
	everyone := everyoneID(t, admin)
	var repacks atomic.Int32
	t.Cleanup(media.SetVoiceRepackForTests(func(b []byte) ([]byte, error) {
		repacks.Add(1)
		return voicefile.Repack(b)
	}))
	t.Cleanup(media.SetVoiceRecheckForTests(func(p *perm.Service, r *http.Request, id uuid.UUID) (context.Context, error) {
		wantStatus(t, "deny attach", putOverwrites(admin, "channels", ch, overwrite("role", everyone, 0, perm.AttachFiles)), http.StatusNoContent)
		return nil, errLostRight
	}))
	wantStatus(t, "right lost", alice.voice(ch, recording(t)), http.StatusForbidden)
	if repacks.Load() != 0 {
		t.Fatal("repacked for somebody who may not send")
	}
	a.requireNothingStored()
}

// blockedRepacks holds every repack until the test lets it go.
func blockedRepacks(t *testing.T) (entered chan struct{}, release func(), most func() int32) {
	t.Helper()
	entered = make(chan struct{}, 32)
	gate := make(chan struct{})
	var inside, high atomic.Int32
	release = sync.OnceFunc(func() { close(gate) })
	t.Cleanup(release)
	t.Cleanup(media.SetVoiceRepackForTests(func(b []byte) ([]byte, error) {
		n := inside.Add(1)
		for m := high.Load(); n > m && !high.CompareAndSwap(m, n); m = high.Load() {
		}
		entered <- struct{}{}
		<-gate
		inside.Add(-1)
		return voicefile.Repack(b)
	}))
	return entered, release, high.Load
}

func (a *app) members(admin *client, n int) []*client {
	a.t.Helper()
	out := make([]*client, n)
	for i := range out {
		out[i] = a.register(admin, fmt.Sprintf("member%d", i))
	}
	return out
}

func TestTenVoiceMessagesAtOnceAreRepackedFourAtATime(t *testing.T) {
	a, admin, ch := voiceApp(t, nil)
	members := a.members(admin, 10)
	data := recording(t)
	entered, release, most := blockedRepacks(t)
	status := make(chan int, len(members))
	for _, m := range members {
		go func() { status <- m.voice(ch, data).status }()
	}
	for range 4 {
		<-entered
	}
	// The other six have nothing to report while they wait: give them the
	// time a fifth place would need to be taken.
	select {
	case <-entered:
		t.Error("a fifth recording was repacked beside four")
	case <-time.After(time.Second):
	}
	release()
	for range members {
		if s := <-status; s != http.StatusCreated {
			t.Errorf("upload: %d", s)
		}
	}
	if most() > 4 {
		t.Errorf("%d repacks at once", most())
	}
}

func TestAVoiceMessageWaitsFiveSecondsForAPlace(t *testing.T) {
	a, admin, ch := voiceApp(t, nil)
	members := a.members(admin, 5)
	data := recording(t)
	entered, release, _ := blockedRepacks(t)
	status := make(chan int, 4)
	for _, m := range members[:4] {
		go func() { status <- m.voice(ch, data).status }()
		<-entered
	}
	start := time.Now()
	wantStatus(t, "every place taken", members[4].voice(ch, data), http.StatusServiceUnavailable)
	if waited := time.Since(start); waited < 5*time.Second {
		t.Errorf("gave up after %s", waited)
	}
	release()
	for range 4 {
		if s := <-status; s != http.StatusCreated {
			t.Errorf("upload: %d", s)
		}
	}
}

// stalledVoice sends the form up to the middle of the file and then nothing.
func (c *client) stalledVoice(ch uuid.UUID) net.Conn {
	c.a.t.Helper()
	conn, _ := c.halfVoice(voiceURL(ch), recording(c.a.t))
	return conn
}

// halfVoice is stalledVoice with this file at this address. It also returns
// what is still to be sent.
func (c *client) halfVoice(address string, data []byte) (net.Conn, []byte) {
	t := c.a.t
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	_ = mw.WriteField("peaks", voicePeaks)
	part, _ := mw.CreateFormFile("file", "x.webm")
	_, _ = part.Write(data)
	_ = mw.Close()
	req, err := http.NewRequest(http.MethodPost, c.a.srv.URL+address, io.NopCloser(bytes.NewReader(buf.Bytes())))
	if err != nil {
		t.Fatal(err)
	}
	req.ContentLength = int64(buf.Len())
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("Origin", c.a.origin())
	for _, ck := range c.http.Jar.Cookies(req.URL) {
		req.AddCookie(ck)
	}
	var raw bytes.Buffer
	if err := req.Write(&raw); err != nil {
		t.Fatal(err)
	}
	conn, err := net.Dial("tcp", req.URL.Host)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	half := raw.Len() - buf.Len()/2
	if _, err := conn.Write(raw.Bytes()[:half]); err != nil {
		t.Fatal(err)
	}
	return conn, raw.Bytes()[half:]
}

func TestAClientThatStopsHalfWayHoldsNoPlaceAndLeavesNothing(t *testing.T) {
	a, admin, ch := voiceApp(t, nil)
	members := a.members(admin, 5)
	var repacks atomic.Int32
	t.Cleanup(media.SetVoiceRepackForTests(func(b []byte) ([]byte, error) {
		repacks.Add(1)
		return voicefile.Repack(b)
	}))
	var stalled []net.Conn
	for _, m := range members[:4] {
		stalled = append(stalled, m.stalledVoice(ch))
	}
	wantStatus(t, "beside four stalled uploads", members[4].voice(ch, recording(t)), http.StatusCreated)
	for _, conn := range stalled {
		// Half a body and the end of it: the server answers and lets go.
		if err := conn.(*net.TCPConn).CloseWrite(); err != nil {
			t.Fatal(err)
		}
		answer, _ := io.ReadAll(conn)
		if !strings.HasPrefix(string(answer), "HTTP/1.1 400") {
			t.Errorf("half a body: %.80q", answer)
		}
	}
	var n int
	if err := a.db.QueryRow(context.Background(), `SELECT COUNT(*) FROM media`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("media rows %d, %v", n, err)
	}
	if repacks.Load() != 1 {
		t.Fatalf("repacks %d, want the whole upload's only", repacks.Load())
	}
}

func TestVoiceMessagesInTheExportAndAfterErasure(t *testing.T) {
	a, admin, ch := voiceApp(t, nil)
	alice := a.register(admin, "alice")
	bob := a.register(admin, "bob")
	wantStatus(t, "alice", alice.voice(ch, recording(t)), http.StatusCreated)
	wantStatus(t, "bob", bob.voice(ch, recording(t)), http.StatusCreated)
	ctx := context.Background()
	// Both have a text (the later step's table): alice asked for bob's.
	if _, err := a.db.Exec(ctx, `INSERT INTO voice_texts (media_id, state, text, asked_by)
		SELECT id, 'done', 'words', $1 FROM media`, alice.user.ID); err != nil {
		t.Fatal(err)
	}

	wantStatus(t, "request", a.requestExport(alice, memberPassword, ""), http.StatusAccepted)
	a.waitForExport(alice)
	res := alice.get("/api/users/me/export/download")
	wantStatus(t, "download", res, http.StatusOK)
	var uploads []struct {
		VoiceMS int `json:"voice_ms"`
	}
	if err := json.Unmarshal([]byte(unzipAll(t, res.body)["uploads.json"]), &uploads); err != nil || len(uploads) != 1 || uploads[0].VoiceMS <= 0 {
		t.Fatalf("uploads.json: %+v, %v", uploads, err)
	}

	wantStatus(t, "erase", a.deleteAccount(alice, memberPassword, ""), http.StatusNoContent)
	var texts, asked int
	if err := a.db.QueryRow(ctx, `SELECT COUNT(*), COUNT(asked_by) FROM voice_texts`).Scan(&texts, &asked); err != nil || texts != 1 || asked != 0 {
		t.Fatalf("voice texts %d (with a name %d), %v: want bob's alone, unnamed", texts, asked, err)
	}
}

var errLostRight = httpx.ErrForbidden("missing permission")
