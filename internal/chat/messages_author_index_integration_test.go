//go:build integration

package chat

import (
	"context"
	"strings"
	"testing"

	"github.com/google/uuid"
)

// Whether a member has written in a conversation is a point lookup on
// (channel_id, user_id); the group send check runs it under the conversation's
// row lock, so it must not walk the member's messages in every channel.
func TestHasMemberWrittenHereLookupUsesTheChannelAuthorIndex(t *testing.T) {
	f := newChatFixture(t)
	ctx := context.Background()
	tx, err := f.p.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SET LOCAL enable_seqscan = off`); err != nil {
		t.Fatal(err)
	}
	rows, err := tx.Query(ctx, `EXPLAIN SELECT 1 FROM messages m WHERE m.channel_id = $1 AND m.user_id = $2`, f.c.ID, uuid.New())
	if err != nil {
		t.Fatal(err)
	}
	var plan strings.Builder
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			t.Fatal(err)
		}
		plan.WriteString(line + "\n")
	}
	rows.Close()
	if !strings.Contains(plan.String(), "messages_channel_author_idx") {
		t.Fatalf("plan does not use messages_channel_author_idx:\n%s", plan.String())
	}
}
