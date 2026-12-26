//go:build integration

package ws

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/testutil"
)

func TestAGuestsTimeInATalkIsNotCountedAndNotKept(t *testing.T) {
	p := testutil.DB(t)
	ctx := context.Background()
	id := perm.NewGuestID()
	if _, err := p.Exec(ctx, `INSERT INTO users (id, username, display_name, password_hash, is_guest) VALUES ($1, 'guest-' || $2, 'Max', '!guest', TRUE)`, id, id.String()[:8]); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = p.Exec(ctx, `DELETE FROM users WHERE id = $1`, id) })
	h := NewHub(p, nil, nil, nil, openPerms())
	h.addVoiceTime(id, uuid.New(), 5*time.Second, seatPublic)
	var secs int64
	if err := p.QueryRow(ctx, `SELECT voice_seconds + public_voice_seconds FROM users WHERE id = $1`, id).Scan(&secs); err != nil || secs != 0 {
		t.Fatalf("a guest has %d seconds, %v", secs, err)
	}
	h.vtimes.mu.Lock()
	defer h.vtimes.mu.Unlock()
	if held := h.vtimes.m[id]; held != nil && held.secs != 0 {
		t.Fatalf("%d seconds of a guest wait to be written again", held.secs)
	}
}
