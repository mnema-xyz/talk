//go:build integration

package testutil

import (
	"context"
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v3/internal/perm"
	"github.com/mnema-xyz/talk/v3/internal/testutil/pgtest"
)

func TestMain(m *testing.M) { os.Exit(Main(m)) }

func TestASecondConnectionOfOneCallerIsReported(t *testing.T) {
	ctx := context.Background()
	// A pool of its own: what this test provokes must not count for the shared one.
	dsn, err := pgtest.DSN()
	if err != nil {
		t.Fatal(err)
	}
	plain, err := connectAndMigrate(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer plain.Close()
	pool, w, err := watchPool(ctx, plain)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	perms := perm.NewService(pool)
	owner := perm.Subject{Owner: true}

	// One after the other, inside the transaction and by the test itself: fine.
	if _, err := perms.Snapshot(ctx); err != nil {
		t.Fatal(err)
	}
	if err := perms.Locked(ctx, owner, func(tx pgx.Tx, _ *perm.Snapshot) error {
		_, err := tx.Exec(ctx, `SELECT 1`)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if err := pgx.BeginFunc(ctx, pool, func(pgx.Tx) error { return pool.Ping(ctx) }); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.TryOutsideBackup(ctx, func() error { _, err := perms.Snapshot(ctx); return err }); err != nil {
		t.Fatal(err)
	}
	if len(w.found) != 0 {
		t.Fatalf("reported without a second connection: %v", w.found)
	}

	for range 2 {
		if err := perms.Locked(ctx, owner, func(pgx.Tx, *perm.Snapshot) error {
			perms.Invalidate()
			_, err := perms.Snapshot(ctx)
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	if len(w.found) != 1 || !strings.Contains(w.found[0], "perm.loadSnapshot") || !strings.Contains(w.found[0], "perm.(*Service).locked") {
		t.Fatalf("reported %v, want the load inside the lock, once", w.found)
	}
}
