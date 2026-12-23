package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gorilla/websocket"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/mnema-xyz/talk/v3/internal/bot"
	"github.com/mnema-xyz/talk/v3/internal/db"
	"github.com/mnema-xyz/talk/v3/internal/perm/permtest"
)

// signInClose connects with the token, in the header or in an IDENTIFY, and
// returns the close code the gateway answers with.
func signInClose(t *testing.T, url, token string, inHeader bool) int {
	t.Helper()
	hdr := http.Header{}
	if inHeader {
		hdr.Set("Authorization", "Bot "+token)
	}
	ws, _, err := websocket.DefaultDialer.Dial(url, hdr)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()
	if !inHeader {
		identify, _ := json.Marshal(map[string]any{"token": token, "intents": 0})
		if err := ws.WriteMessage(websocket.TextMessage, marshal(OpIdentify, json.RawMessage(identify))); err != nil {
			t.Fatal(err)
		}
	}
	for {
		if _, _, err := ws.ReadMessage(); err != nil {
			var closed *websocket.CloseError
			if !errors.As(err, &closed) {
				t.Fatalf("the connection ended without a close code: %v", err)
			}
			return closed.Code
		}
	}
}

// A bot stops for good after 4004. A token the server could not look up may be
// a good one, so it gets a code after which the bot connects again.
func TestOnlyARefusedTokenClosesForGood(t *testing.T) {
	// Nothing listens there: every lookup that reaches the database fails.
	pool, err := pgxpool.New(context.Background(), "postgres://nobody@127.0.0.1:1/none?sslmode=disable&connect_timeout=2")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	p := &db.Pool{Pool: pool}
	perms := permtest.NewFixture().Service()
	g := New(Config{DB: p, Perms: perms, Auth: bot.NewAuthenticator(p, perms)})
	srv := httptest.NewServer(http.HandlerFunc(g.serve))
	t.Cleanup(srv.Close)
	url := "ws" + strings.TrimPrefix(srv.URL, "http")

	wellFormed := bot.TokenPrefix + strings.Repeat("x", 43)
	for name, inHeader := range map[string]bool{"header": true, "identify": false} {
		if code := signInClose(t, url, wellFormed, inHeader); code != websocket.CloseInternalServerErr {
			t.Errorf("%s, lookup failed: closed with %d, want %d", name, code, websocket.CloseInternalServerErr)
		}
		if code := signInClose(t, url, "no-token", inHeader); code != CloseAuthFailed {
			t.Errorf("%s, no token of ours: closed with %d, want %d", name, code, CloseAuthFailed)
		}
	}
}
