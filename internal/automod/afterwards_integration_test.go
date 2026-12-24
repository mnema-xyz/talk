//go:build integration

package automod

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v3/internal/perm"
)

// What a rule or the raid protection decided is stored even when the client
// hangs up in that moment: the message, the refusal and the account stay too.
func TestAHitIsRecordedAlthoughTheClientIsGone(t *testing.T) {
	p := newStore(t)
	ctx := context.Background()
	e := New(p, perm.NewService(p), nil, nil)
	for _, in := range []RuleInput{
		{Kind: KindWords, Name: "Watch", Enabled: true, Action: ActionFlag, TimeoutSeconds: 60, Config: Settings{Words: []string{"badword"}}},
		{Kind: KindRaid, Name: "Raid", Enabled: true, Action: ActionFlag, Config: Settings{Joins: 2, WindowSeconds: 600, RestrictSeconds: 300}},
	} {
		if _, err := CreateRule(ctx, p, normalized(in)); err != nil {
			t.Fatal(err)
		}
	}
	gone, hangUp := context.WithCancel(ctx)
	hangUp()
	silenced := func(id uuid.UUID) bool {
		var yes bool
		if err := p.QueryRow(ctx, `SELECT COALESCE(timeout_until > NOW(), FALSE) FROM users WHERE id = $1`, id).Scan(&yes); err != nil {
			t.Fatal(err)
		}
		return yes
	}

	author := newUser(t, p, "author")
	pending, err := e.Check(ctx, Post{UserID: author, Content: "badword"})
	if err != nil || pending == nil {
		t.Fatalf("the rule must flag: %v %v", pending, err)
	}
	pending.Commit(gone, uuid.Nil)
	var entries int
	if err := p.QueryRow(ctx, `SELECT COUNT(*) FROM message_reports WHERE source = 'automod' AND reported_user_id = $1`, author).Scan(&entries); err != nil {
		t.Fatal(err)
	}
	if entries != 1 || !silenced(author) {
		t.Errorf("%d queue entries, timed out %v; want 1 and true", entries, silenced(author))
	}

	if _, err := p.Exec(ctx, `UPDATE users SET created_at = NOW() - INTERVAL '1 day'`); err != nil {
		t.Fatal(err)
	}
	first, last := newUser(t, p, "joiner_one"), newUser(t, p, "joiner_two")
	e.OnJoin(gone, newUser(t, p, "joiner_three"))
	if !silenced(first) || !silenced(last) {
		t.Errorf("raid protection restricted %v and %v, want both", silenced(first), silenced(last))
	}

	if ctx, cancel := afterwards(gone); ctx.Err() != nil {
		t.Error("the work is cancelled with the request")
	} else {
		cancel()
		if deadline, ok := ctx.Deadline(); !ok || time.Until(deadline) > time.Minute {
			t.Error("the work has no time limit")
		}
	}
}
