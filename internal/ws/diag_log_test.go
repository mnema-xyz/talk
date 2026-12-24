package ws

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v3/internal/auth"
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
