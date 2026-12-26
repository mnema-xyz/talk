//go:build integration

package testutil

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/db"
)

// lockWaitCap ends a wait for a state that never comes, because the statement
// under test no longer takes the lock. It is not a budget for a slow machine:
// a test that works goes on as soon as the database shows the state.
const lockWaitCap = 30 * time.Second

// WaitForLockWaiters returns once n sessions of the test database wait for a
// lock that somebody else holds. A test that needs another request to be stuck
// at a lock asks the database for that; a fixed sleep only hopes that the
// request got there in time, and on a busy machine it did not.
func WaitForLockWaiters(t testing.TB, p *db.Pool, n int) {
	t.Helper()
	if err := AwaitLockWaiters(context.Background(), p, n, 0); err != nil {
		t.Fatal(err)
	}
}

// AwaitLockWaiters is WaitForLockWaiters for code that does not run on the
// test's goroutine (the hook of a statement), where a test must not be failed.
// Only sessions that have waited for at least the given time count, measured by
// the database from the moment it queued them. It also ends with an error when
// ctx does: cancel it when the request has answered, and a request that never
// had to wait is known at once.
func AwaitLockWaiters(ctx context.Context, p *db.Pool, n int, atLeast time.Duration) error {
	ctx, cancel := context.WithTimeout(ctx, lockWaitCap)
	defer cancel()
	tick := time.NewTicker(5 * time.Millisecond)
	defer tick.Stop()
	for {
		var waiting int
		if err := p.QueryRow(ctx, `
			SELECT COUNT(DISTINCT l.pid) FROM pg_locks l JOIN pg_stat_activity s ON s.pid = l.pid
			WHERE NOT l.granted AND s.datname = current_database()
			  AND l.waitstart <= clock_timestamp() - make_interval(secs => $1)`, atLeast.Seconds()).Scan(&waiting); err != nil {
			return fmt.Errorf("no %d sessions waited for a lock for %v: %w", n, atLeast, err)
		}
		if waiting >= n {
			return nil
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("%d of %d sessions waited for a lock for %v: %w", waiting, n, atLeast, ctx.Err())
		case <-tick.C:
		}
	}
}
