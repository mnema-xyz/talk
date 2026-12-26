//go:build integration

package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/mnema-xyz/talk/v3/internal/testutil"
)

// Deleting a channel (the route, and the undo of a Discord import, through
// DeleteChannelsTx) removes its messages by cascade and then the hidden bot
// account of its incoming webhook. Deleting an incoming webhook sets webhook_id
// NULL on every message of it, which locks them, and then deletes its bot
// account. A delete of one of these messages takes the author's row before the
// message's (lockMessageForDelete), so both must take the bot account's row
// before they touch the messages: the other order is a lock cycle (review
// rounds 2 and 3 of the timed messages).
//
// The tests stop such a delete in the middle: somebody holds the newest of the
// messages, so it has the older ones and waits. What it holds then does not
// depend on how fast the machine is.

type channelDeleteWorld struct {
	a     *app
	owner *client
}

// webhookChannel makes a channel with an incoming webhook and three of its
// messages, the oldest first.
func (w *channelDeleteWorld) webhookChannel(t *testing.T) (ch, hook, bot uuid.UUID, msgs []uuid.UUID) {
	t.Helper()
	res := w.owner.post("/api/admin/channels", map[string]any{"name": "hooked", "type": "text"})
	wantStatus(t, "channel", res, http.StatusCreated)
	res.decodeID(t, &ch)
	wantStatus(t, "webhook", w.owner.post("/api/admin/channels/"+ch.String()+"/webhooks", map[string]any{"name": "feed"}), http.StatusCreated)
	ctx := context.Background()
	if err := w.a.db.QueryRow(ctx, `SELECT id, bot_user_id FROM webhooks WHERE channel_id = $1`, ch).Scan(&hook, &bot); err != nil {
		t.Fatal(err)
	}
	for n := range 3 {
		var id uuid.UUID
		if err := w.a.db.QueryRow(ctx, `INSERT INTO messages (channel_id, user_id, webhook_id, content, created_at)
			VALUES ($1, $2, $3, 'feed', now() - make_interval(secs => 3 - $4::int)) RETURNING id`, ch, bot, hook, n).Scan(&id); err != nil {
			t.Fatal(err)
		}
		msgs = append(msgs, id)
	}
	return ch, hook, bot, msgs
}

// whileMessagesAreDeleted runs remove, stops it at the newest message, checks
// that it holds the bot account by then, has the oldest message deleted
// meanwhile, and lets both finish.
func (w *channelDeleteWorld) whileMessagesAreDeleted(t *testing.T, remove func(ch, hook uuid.UUID) response) (ch, hook uuid.UUID) {
	t.Helper()
	ch, hook, bot, msgs := w.webhookChannel(t)
	ctx := context.Background()
	removed, deleted := make(chan response, 1), make(chan response, 1)
	err := pgx.BeginFunc(ctx, w.a.db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT 1 FROM messages WHERE id = $1 FOR UPDATE`, msgs[2]); err != nil {
			return err
		}
		go func() { removed <- remove(ch, hook) }()
		if err := testutil.AwaitLockWaiters(ctx, w.a.db, 1, 0); err != nil {
			return err
		}
		_, err := w.a.db.Exec(ctx, `SELECT 1 FROM users WHERE id = $1 FOR KEY SHARE NOWAIT`, bot)
		if pg := (*pgconn.PgError)(nil); !errors.As(err, &pg) || pg.Code != "55P03" {
			return fmt.Errorf("the messages are locked and the bot account is not (%v): a lock cycle with the delete of a message", err)
		}
		go func() {
			deleted <- w.owner.delete("/api/channels/" + ch.String() + "/messages/" + msgs[0].String())
		}()
		return testutil.AwaitLockWaiters(ctx, w.a.db, 2, 0)
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := statusErr(<-removed, http.StatusNoContent, http.StatusOK); err != nil {
		t.Errorf("the delete that was stopped: %v", err)
	}
	if err := statusErr(<-deleted, http.StatusNoContent, http.StatusNotFound); err != nil {
		t.Errorf("the delete of the message: %v", err)
	}
	return ch, hook
}

func TestDeletingAWebhooksChannelWhileItsMessageIsDeletedDoesNotDeadlock(t *testing.T) {
	a := newTimedApp(t)
	w := &channelDeleteWorld{a: a, owner: a.seedAdmin()}
	ch, _ := w.whileMessagesAreDeleted(t, func(ch, _ uuid.UUID) response {
		return w.owner.delete("/api/admin/channels/" + ch.String())
	})
	if n := a.count(`SELECT COUNT(*) FROM channels WHERE id = $1`, ch); n != 0 {
		t.Error("the channel is still there")
	}
}

func TestDeletingAWebhookWhileItsMessageIsDeletedDoesNotDeadlock(t *testing.T) {
	a := newTimedApp(t)
	w := &channelDeleteWorld{a: a, owner: a.seedAdmin()}
	_, hook := w.whileMessagesAreDeleted(t, func(_, hook uuid.UUID) response {
		return w.owner.delete("/api/admin/webhooks/" + hook.String())
	})
	if n := a.count(`SELECT COUNT(*) FROM webhooks WHERE id = $1`, hook); n != 0 {
		t.Error("the webhook is still there")
	}
}
