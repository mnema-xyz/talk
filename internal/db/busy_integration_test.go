//go:build integration

package db

import (
	"context"
	"errors"
	"testing"
	"time"
)

// busyPool is a pool whose only connection is taken until free is called, and
// whose callers wait 100 ms for one. The short limit starts once the
// connection stands: opening one takes longer than that on a busy machine.
func busyPool(t *testing.T) (p *Pool, free func()) {
	t.Helper()
	p = scratchPoolWith(t, Options{MaxConns: 1, StatementTimeout: 5 * time.Second, AcquireTimeout: time.Minute})
	conn, err := p.Acquire(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(conn.Release)
	p.Config().ConnConfig.Tracer.(*poolTracer).wait = 100 * time.Millisecond
	return p, conn.Release
}

func TestAPoolWithoutAFreeConnectionAnswersBusy(t *testing.T) {
	p, free := busyPool(t)
	ctx := context.Background()
	_, err := p.Exec(ctx, `SELECT 1`)
	if !IsBusy(err) || !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("a statement ended with %v, want ErrBusy", err)
	}
	if _, err := p.Begin(ctx); !IsBusy(err) {
		t.Errorf("a transaction ended with %v, want ErrBusy", err)
	}
	free()
	if _, err := p.Exec(ctx, `SELECT 1`); err != nil {
		t.Errorf("a statement on the freed connection: %v", err)
	}
}

func TestTheCallersOwnEndIsNotMistakenForABusyPool(t *testing.T) {
	p, _ := busyPool(t)
	short, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	if err := p.Ping(short); IsBusy(err) || !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("the caller's deadline gave %v, want its own error", err)
	}
	gone, leave := context.WithCancel(context.Background())
	leave()
	if err := p.Ping(gone); IsBusy(err) || !errors.Is(err, context.Canceled) {
		t.Errorf("a caller that left got %v, want its own error", err)
	}
}

func TestTheWaitLimitDoesNotCutStatementsShort(t *testing.T) {
	p, free := busyPool(t)
	free()
	if _, err := p.Exec(context.Background(), `SELECT pg_sleep(0.4)`); err != nil {
		t.Errorf("a statement longer than the wait limit: %v", err)
	}
}

func TestBulkWorkWaitsLongerForAConnection(t *testing.T) {
	p, free := busyPool(t)
	time.AfterFunc(400*time.Millisecond, free)
	bulk := WithStatementTimeout(context.Background(), BulkStatementTimeout)
	if _, err := p.Exec(bulk, `SELECT 1`); err != nil {
		t.Errorf("bulk work behind a busy pool: %v", err)
	}
}
