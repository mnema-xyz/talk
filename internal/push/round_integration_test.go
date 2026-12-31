//go:build integration

package push

import (
	"context"
	"net/http"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestARoundPushOpensTheCardAndKeepsToTheMembersQuiet(t *testing.T) {
	e := newEnv(t, http.StatusCreated)
	ctx := context.Background()
	alice := e.member("alice")
	message := uuid.New()
	r := Round{Kind: RoundReady, ID: uuid.New(), ChannelID: &e.general, MessageID: &message, Question: "Chess, @alice?", Start: time.Now().Add(20 * time.Minute)}
	send := func() {
		t.Helper()
		if err := e.svc.SendRound(ctx, alice.id, r); err != nil {
			t.Fatal(err)
		}
	}
	for name, q := range map[string]struct{ on, off string }{
		"do not disturb":    {`UPDATE users SET presence = 'dnd'`, `UPDATE users SET presence = 'online'`},
		"focus":             {`UPDATE users SET presence = 'focus'`, `UPDATE users SET presence = 'online'`},
		"a muted channel":   {`INSERT INTO channel_reads (channel_id, user_id, notify_level) SELECT c.id, u.id, 'mute' FROM channels c, users u WHERE c.name = 'general'`, `DELETE FROM channel_reads`},
		"a disabled member": {`UPDATE users SET disabled_at = NOW()`, `UPDATE users SET disabled_at = NULL`},
	} {
		e.exec(q.on)
		send()
		time.Sleep(100 * time.Millisecond) // a push that is wrongly sent has arrived by now
		if n := len(e.requestsTo("/device/alice")); n != 0 {
			t.Fatalf("%s: %d pushes", name, n)
		}
		e.exec(q.off)
	}
	send()
	raw := e.pushedTo("/device/alice", 1)[0]
	if ttl, err := strconv.Atoi(raw.header.Get("TTL")); err != nil || ttl < 19*60 || ttl > 20*60 {
		t.Errorf("a push that says 20 minutes waits %q seconds", raw.header.Get("TTL"))
	}
	got := e.content(alice, raw)
	if got.Type != typeMessage || got.ChannelID == nil || *got.ChannelID != e.general || got.MessageID == nil || *got.MessageID != message ||
		got.Title != "Who’s in? “Chess, @Display alice?”" || got.Body != "That’s enough people. It starts in 20 minutes." {
		t.Fatalf("payload: %+v", got)
	}
	e.exec(`UPDATE users SET push_preview = FALSE`)
	send()
	if got := e.content(alice, e.pushedTo("/device/alice", 2)[1]); got.Title != "Who’s in?" {
		t.Errorf("without previews: %q", got.Title)
	}
	var off *Service
	if err := off.SendRound(ctx, alice.id, r); err != nil {
		t.Errorf("push is off: %v", err)
	}
}
