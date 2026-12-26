//go:build integration

package guestchat

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/chat/messages"
	"github.com/mnema-xyz/talk/v4/internal/guest"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/testutil"
)

func TestMain(m *testing.M) { os.Exit(testutil.Main(m)) }

// The database picks the messages and Sees decides about each: the two must
// say the same about every kind of message, or a page has holes or a leak
// hangs on one of them alone.
func TestTheDatabaseAndTheRuleSeeTheSameMessages(t *testing.T) {
	p := testutil.DB(t)
	testutil.Reset(t, p)
	ctx := context.Background()
	id := func(sql string, args ...any) uuid.UUID {
		t.Helper()
		var id uuid.UUID
		if err := p.QueryRow(ctx, sql, args...).Scan(&id); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
		return id
	}
	since := time.Now().Add(-time.Hour).Truncate(time.Microsecond)
	author := id(`INSERT INTO users (username, display_name, password_hash) VALUES ('anna', 'Anna', 'x') RETURNING id`)
	var all, channels, roots []uuid.UUID
	for _, kind := range []string{"text", "forum"} {
		ch := id(`INSERT INTO channels (name, type) VALUES ($1, $1) RETURNING id`, kind)
		channels = append(channels, ch)
		for _, at := range []time.Time{since.Add(-time.Minute), since, since.Add(time.Microsecond), since.Add(time.Minute)} {
			root := id(`INSERT INTO messages (channel_id, user_id, title, content, created_at) VALUES ($1, $2, 't', 'x', $3) RETURNING id`, ch, author, at)
			reply := id(`INSERT INTO messages (channel_id, user_id, parent_id, content, created_at) VALUES ($1, $2, $3, 'x', $4) RETURNING id`, ch, author, root, since.Add(2*time.Minute))
			roots, all = append(roots, root), append(all, root, reply)
		}
	}
	a := &API{DB: p}
	for _, ch := range channels {
		for _, link := range []perm.GuestLink{{Kind: perm.GuestTalk, Channel: ch}, {Kind: perm.GuestChat, Channel: ch},
			{Kind: perm.GuestPost, Channel: ch, Post: roots[1]}, {Kind: perm.GuestPost, Channel: ch, Post: roots[6]}} {
			v := &guest.Visitor{Visit: perm.GuestVisit{Since: since, Link: link}}
			listed, err := a.list(ctx, v, nil, 100)
			if err != nil {
				t.Fatal(err)
			}
			got := map[uuid.UUID]bool{}
			for _, m := range listed {
				got[m.ID] = true
			}
			n := 0
			for _, mid := range all {
				m, err := messages.GetMessage(ctx, p, mid)
				if err != nil {
					t.Fatal(err)
				}
				want := v.Visit.Sees(seenMessage(m))
				if want {
					n++
				}
				if got[mid] != want {
					t.Errorf("%s in %s: message from %v (answer: %v): the database says %v, the rule %v", link.Kind, ch, m.CreatedAt.Sub(since), m.ParentID != nil, got[mid], want)
				}
			}
			if n == 0 && link.Kind != perm.GuestPost {
				t.Errorf("control: %s in %s shows nothing at all", link.Kind, ch)
			}
		}
	}
}
