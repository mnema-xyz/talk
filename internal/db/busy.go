package db

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// ErrBusy is what a query or transaction fails with when no connection of the
// pool could be had in time: nothing was sent to the database. It is a
// context.DeadlineExceeded to callers that ask for one.
var ErrBusy error = busyError{}

type busyError struct{}

func (busyError) Error() string { return "no database connection became available in time" }
func (busyError) Unwrap() error { return context.DeadlineExceeded }

// IsBusy reports whether err is ErrBusy.
func IsBusy(err error) bool { return errors.Is(err, ErrBusy) }

// acquireLimit bounds the wait for a connection. pgxpool uses the context
// TraceAcquireStart returns for getting the connection and for nothing else,
// so the statements that follow keep the caller's own limits.
type acquireLimit struct{ wait time.Duration }

// waitFor is how long a caller with ctx may wait. Work marked with
// WithStatementTimeout is background work that may take long: it waits as
// long as one of its statements may run.
func (l acquireLimit) waitFor(ctx context.Context) (time.Duration, bool) {
	d, marked := ctx.Value(statementTimeoutKey{}).(time.Duration)
	if marked && d == 0 {
		return 0, false
	}
	return max(l.wait, d), true
}

func (l acquireLimit) TraceAcquireStart(ctx context.Context, _ *pgxpool.Pool, _ pgxpool.TraceAcquireStartData) context.Context {
	wait, limited := l.waitFor(ctx)
	if !limited {
		return ctx
	}
	limitedCtx, cancel := context.WithTimeoutCause(ctx, wait, ErrBusy)
	return &acquireContext{Context: limitedCtx, cancel: cancel}
}

func (acquireLimit) TraceAcquireEnd(ctx context.Context, _ *pgxpool.Pool, _ pgxpool.TraceAcquireEndData) {
	if c, ok := ctx.(*acquireContext); ok {
		c.cancel()
	}
}

// acquireContext ends with ErrBusy when the wait ran out, and with the
// caller's own error when that came first: the pool passes Err on as it is.
type acquireContext struct {
	context.Context
	cancel context.CancelFunc
}

func (c *acquireContext) Err() error {
	err := c.Context.Err()
	if err != nil && context.Cause(c.Context) == ErrBusy {
		return ErrBusy
	}
	return err
}
