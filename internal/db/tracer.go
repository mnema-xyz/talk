package db

import (
	"context"
	"sync/atomic"

	"github.com/jackc/pgx/v5"
)

// poolTracer is the pool's one tracer: it counts the queries that ended
// without an error and bounds the wait for a connection.
type poolTracer struct {
	acquireLimit
	done *atomic.Int64
}

func (*poolTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	return ctx
}

func (t *poolTracer) TraceQueryEnd(_ context.Context, _ *pgx.Conn, data pgx.TraceQueryEndData) {
	if data.Err == nil {
		t.done.Add(1)
	}
}
