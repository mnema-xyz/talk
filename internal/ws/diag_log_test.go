package ws

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// A browser reporting a failed ICE connection reaches the default log level;
// its other diagnostics stay at debug.
func TestClientDiagLogsFailedICEAtWarn(t *testing.T) {
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelInfo})))
	t.Cleanup(func() { slog.SetDefault(previous) })

	c := &Client{User: auth.User{ID: uuid.New(), Username: "marvin"}}
	c.handleDiag(json.RawMessage(`{"event":"ice","ice":"connected"}`))
	if logs.Len() != 0 {
		t.Fatalf("a healthy report is logged above debug: %s", logs.String())
	}
	c.handleDiag(json.RawMessage(`{"event":"ice","ice":"failed","candidates":{"udp/host":1},"ice_servers":0}`))
	out := logs.String()
	for _, want := range []string{"level=WARN", "webrtc client diag", "user=marvin", "udp/host"} {
		if !strings.Contains(out, want) {
			t.Errorf("log lacks %q: %s", want, out)
		}
	}
}

// A page that renewed its call because its lines carried nothing is seen at the
// default log level: how often, not who, and no page can fill the log with it.
func TestClientDiagLogsARenewedCallOncePerConnectionWithoutNames(t *testing.T) {
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelInfo})))
	t.Cleanup(func() { slog.SetDefault(previous) })

	id := uuid.New()
	page := func() *Client {
		c := &Client{User: auth.User{ID: id, Username: "marvin"}}
		c.nameConn("conn-1")
		return c
	}
	c := page()
	for range 3 {
		c.handleDiag(json.RawMessage(`{"event":"dead_lines","lines":2,"renewal":1,"note":"marvin says hello"}`))
	}
	out := logs.String()
	if strings.Count(out, "\n") != 1 {
		t.Fatalf("want one line per connection, got: %s", out)
	}
	for _, want := range []string{"level=WARN", "carried nothing", "lines=2", "renewal=1"} {
		if !strings.Contains(out, want) {
			t.Errorf("log lacks %q: %s", want, out)
		}
	}
	for _, private := range []string{"marvin", id.String(), "conn-1"} {
		if strings.Contains(out, private) {
			t.Errorf("log names %q: %s", private, out)
		}
	}
	// The page comes back on a new connection; its next renewal is a line of its own.
	page().handleDiag(json.RawMessage(`{"event":"dead_lines","lines":2,"renewal":2}`))
	if !strings.Contains(logs.String(), "renewal=2") {
		t.Errorf("the next renewal is not logged: %s", logs.String())
	}
}

// How a shared screen does is in the log at the default level, so a report of
// yesterday can be judged: a line for the sender and one for the viewer, each
// once a minute, and nothing in them that names anybody or that a page made up.
func TestClientDiagLogsASharedScreenOncePerMinuteAndDirection(t *testing.T) {
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelInfo})))
	t.Cleanup(func() { slog.SetDefault(previous) })
	lines := func(c *Client, payload string, at time.Time) string {
		logs.Reset()
		c.logShares(json.RawMessage(payload), at)
		return logs.String()
	}

	c := &Client{User: auth.User{ID: uuid.New(), Username: "marvin"}}
	c.nameConn("conn-1")
	now := time.Now()
	const report = `{"event":"stream","avail":5200,"video":[
		{"dir":"out","screen":false,"codec":"video/VP8","size":"3840x2160","fps":30,"kbps":900},
		{"dir":"out","screen":true,"codec":"video/H264","size":"2560x1440","fps":0,"kbps":0},
		{"dir":"out","screen":true,"codec":"video/H264","size":"1280x720","fps":55,"src":60,"kbps":3700,"limit":"bandwidth","hw":true},
		{"dir":"in","screen":true,"codec":"video/VP8","size":"1920x1080","fps":29,"kbps":4100,"freezes":2}]}`
	out := lines(c, report, now)
	for _, want := range []string{
		`msg="shared screen sent" conn_id=conn-1 codec=H264 width=1280 height=720 fps=55 kbps=3700 capture_fps=60 limit=bandwidth available_kbps=5200 hardware=true`,
		`msg="shared screen watched" conn_id=conn-1 codec=VP8 width=1920 height=1080 fps=29 kbps=4100 freezes=2`,
	} {
		if !strings.Contains(out, want) {
			t.Errorf("log lacks %q:\n%s", want, out)
		}
	}
	if strings.Count(out, "\n") != 2 || strings.Contains(out, "marvin") {
		t.Errorf("want two lines without a name, got:\n%s", out)
	}
	if out := lines(c, report, now.Add(shareLogEvery-time.Second)); out != "" {
		t.Errorf("logged again within the minute:\n%s", out)
	}
	if out := lines(c, report, now.Add(shareLogEvery)); strings.Count(out, "\n") != 2 {
		t.Errorf("not logged after a minute:\n%s", out)
	}

	// What is not a number or a word a browser uses stays out of the log.
	made := lines(c, `{"video":[{"dir":"out","screen":true,"codec":"hello","size":"secretxword","limit":"note","fps":1e300,"kbps":-5}]}`, now.Add(time.Hour))
	if !strings.Contains(made, `codec="" width=0 height=0 fps=1000000 kbps=0`) || strings.Contains(made, "hello") || strings.Contains(made, "secret") || strings.Contains(made, "note") {
		t.Errorf("a page's own words are in the log:\n%s", made)
	}
	// A page's first report has no bitrate yet; a screen that stands still has one, zero.
	if out := lines(c, `{"video":[{"dir":"in","screen":true,"size":"1280x720","kbps":null}]}`, now.Add(3*time.Hour)); out != "" {
		t.Errorf("logged before anything was measured:\n%s", out)
	}
	if out := lines(c, `{"video":[{"dir":"in","screen":true,"size":"1280x720","kbps":0}]}`, now.Add(3*time.Hour)); !strings.Contains(out, "fps=0 kbps=0") {
		t.Errorf("a screen that stands still is not logged:\n%s", out)
	}
	// A camera alone, a broken report and a guest's page write nothing.
	later := now.Add(5 * time.Hour)
	if out := lines(c, `{"video":[{"dir":"out","codec":"video/VP8","size":"640x360"}]}`, later) + lines(c, `[]`, later); out != "" {
		t.Errorf("logged without a shared screen:\n%s", out)
	}
	if out := lines(&Client{visit: &perm.GuestVisit{}}, report, later); out != "" {
		t.Errorf("a guest's page is logged:\n%s", out)
	}
}

func TestTheReportOfAPageReachesTheShareLog(t *testing.T) {
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelInfo})))
	t.Cleanup(func() { slog.SetDefault(previous) })
	c := &Client{User: auth.User{ID: uuid.New(), Username: "marvin"}}
	c.handleDiag(json.RawMessage(`{"event":"stream","video":[{"dir":"in","screen":true,"size":"1280x720","fps":8,"kbps":300,"freezes":3}]}`))
	if out := logs.String(); !strings.Contains(out, "shared screen watched") || !strings.Contains(out, "fps=8") {
		t.Fatalf("the report left no line: %s", out)
	}
}
