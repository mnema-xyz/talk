//go:build integration

package account

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

func mustExec(t *testing.T, p *db.Pool, sql string, args ...any) {
	t.Helper()
	if _, err := p.Exec(context.Background(), sql, args...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

func count(t *testing.T, p *db.Pool, sql string, args ...any) (n int) {
	t.Helper()
	if err := p.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
	return n
}

func erase(t *testing.T, p *db.Pool, id uuid.UUID) {
	t.Helper()
	ctx := context.Background()
	if err := pgx.BeginFunc(ctx, p, func(tx pgx.Tx) error { _, err := eraseWith(ctx, tx, id, nil); return err }); err != nil {
		t.Fatalf("erase %s: %v", id, err)
	}
}

// comeIn stores a link of maker's and n guests who came through it.
func comeIn(t *testing.T, p *db.Pool, maker *auth.User, n int) []uuid.UUID {
	t.Helper()
	ctx := context.Background()
	var link uuid.UUID
	if err := p.QueryRow(ctx, `WITH c AS (INSERT INTO channels (name, type) VALUES ('lounge', 'voice') RETURNING id)
		INSERT INTO guest_links (code, scope, channel_id, created_by, max_guests, expires_at)
		SELECT 'x7Kp2mQa', 'talk', id, $1, 10, NOW() + INTERVAL '1 hour' FROM c RETURNING id`, maker.ID).Scan(&link); err != nil {
		t.Fatal(err)
	}
	out := make([]uuid.UUID, n)
	for i := range out {
		out[i] = perm.NewGuestID()
		mustExec(t, p, `INSERT INTO users (id, username, display_name, password_hash, is_guest) VALUES ($1, 'guest-' || $2, 'Max', '!guest', TRUE)`, out[i], out[i].String()[:8])
		mustExec(t, p, `INSERT INTO guests (user_id, link_id) VALUES ($1, $2)`, out[i], link)
	}
	return out
}

func TestEveryGuestAndEveryFormerGuestCanBeErased(t *testing.T) {
	p, _, member := authFixture(t)
	ids := comeIn(t, p, member, 4)
	mustExec(t, p, `DELETE FROM guests WHERE user_id = ANY($1)`, ids[2:])
	mustExec(t, p, `UPDATE users SET is_guest = FALSE, taken_in_by = $2 WHERE id = ANY($1)`, ids[2:], member.ID)
	for _, id := range ids {
		erase(t, p, id)
	}
	if n := count(t, p, `SELECT COUNT(DISTINCT username) FROM users WHERE id = ANY($1) AND display_name = 'Deleted member' AND deleted_at IS NOT NULL AND taken_in_by IS NULL`, ids); n != 4 {
		t.Errorf("%d of 4 are erased under a name of their own", n)
	}
	if n := count(t, p, `SELECT COUNT(*) FROM users WHERE id = ANY($1) AND is_guest`, ids); n != 2 {
		t.Errorf("%d erased guests are still marked as guests, want the 2 who never became members", n)
	}
	if n := count(t, p, `SELECT COUNT(*) FROM guests`); n != 0 {
		t.Errorf("%d visits are left", n)
	}
}

func TestErasingAMemberTakesTheirLinksAndTheirNameFromTheGuests(t *testing.T) {
	p, admin, member := authFixture(t)
	ids := comeIn(t, p, member, 3)
	mustExec(t, p, `UPDATE guests SET signup_by = $2 WHERE user_id = $1`, ids[0], member.ID)
	mustExec(t, p, `UPDATE guests SET signup_by = $2 WHERE user_id = $1`, ids[1], admin.ID)
	mustExec(t, p, `DELETE FROM guests WHERE user_id = $1`, ids[2])
	mustExec(t, p, `UPDATE users SET is_guest = FALSE, taken_in_by = $2 WHERE id = $1`, ids[2], member.ID)
	erase(t, p, member.ID)
	if n := count(t, p, `SELECT COUNT(*) FROM guest_links WHERE closed_at IS NULL`); n != 0 {
		t.Error("the links of the erased member still open")
	}
	if n := count(t, p, `SELECT COUNT(*) FROM guests WHERE link_id IS NOT NULL`); n != 2 {
		t.Errorf("%d of 2 visits still know who invited", n)
	}
	if n := count(t, p, `SELECT COUNT(*) FROM guests WHERE signup_by IS NOT NULL`); n != 1 {
		t.Errorf("%d permissions to become a member are left, want only the other member's", n)
	}
	if n := count(t, p, `SELECT COUNT(*) FROM users WHERE taken_in_by IS NOT NULL`); n != 0 {
		t.Error("a former guest still names the erased member")
	}
	if _, err := p.Exec(context.Background(), `UPDATE guests SET signup_by = $1`, member.ID); err == nil {
		t.Error("a guest can still be taken in by an erased member")
	}
}
