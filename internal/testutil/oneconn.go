//go:build integration

package testutil

import (
	"context"
	"fmt"
	"os"
	"runtime"
	"slices"
	"strings"
	"sync"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/mnema-xyz/talk/v4/internal/db"
)

// oneConn watches a pool for code that takes a connection while it holds one:
// inside a transaction it left the pool for, or while it reads open rows.
// Enough such callers at once hold every connection and wait for one more
// forever, so the shared test pool reports each place (see Main).
//
// A caller is a goroutine: a transaction's closure uses the context from
// outside it, so nothing in the context tells that it runs inside. Work a
// holder hands to another goroutine and waits for is not seen.
type oneConn struct {
	poolTracer
	mu      sync.Mutex
	holders map[*pgx.Conn]holder
	found   []string
}

// poolTracer is what db.Connect puts on a pool.
type poolTracer interface {
	pgx.QueryTracer
	pgxpool.AcquireTracer
}

type holder struct{ goroutine, site string }

// allowedHolders keep a connection for a whole job on purpose. Add one only
// when the number of such jobs at once is bounded far below the pool's size.
var allowedHolders = []string{
	// The advisory lock against an online backup belongs to its session. Its
	// holders are the single sweeps, two data exports and the Owner's cleanup.
	"db.(*Pool).TryOutsideBackup",
}

// watchPool returns p with its connections watched.
func watchPool(ctx context.Context, p *db.Pool) (*db.Pool, *oneConn, error) {
	config := p.Config()
	w := &oneConn{poolTracer: config.ConnConfig.Tracer.(poolTracer), holders: map[*pgx.Conn]holder{}}
	config.ConnConfig.Tracer = w
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		return nil, nil, err
	}
	watched := *p
	watched.Pool = pool
	return &watched, w, nil
}

func (w *oneConn) TraceAcquireStart(ctx context.Context, pool *pgxpool.Pool, data pgxpool.TraceAcquireStartData) context.Context {
	goroutine, site := caller()
	w.mu.Lock()
	for _, h := range w.holders {
		if h.goroutine == goroutine && site != "" {
			if hit := fmt.Sprintf("%s takes a connection while %s holds one", site, h.site); !slices.Contains(w.found, hit) {
				w.found = append(w.found, hit)
			}
		}
	}
	w.mu.Unlock()
	return w.poolTracer.TraceAcquireStart(ctx, pool, data)
}

func (w *oneConn) TraceAcquireEnd(ctx context.Context, pool *pgxpool.Pool, data pgxpool.TraceAcquireEndData) {
	w.poolTracer.TraceAcquireEnd(ctx, pool, data)
	goroutine, site := caller()
	if data.Conn == nil || site == "" || slices.ContainsFunc(allowedHolders, func(a string) bool { return strings.Contains(site, a) }) {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.holders[data.Conn] = holder{goroutine, site}
}

func (w *oneConn) TraceRelease(_ *pgxpool.Pool, data pgxpool.TraceReleaseData) {
	w.mu.Lock()
	defer w.mu.Unlock()
	delete(w.holders, data.Conn)
}

// report prints what was found and tells whether there was anything.
func (w *oneConn) report() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, hit := range w.found {
		fmt.Fprintln(os.Stderr, "one connection at a time:", hit)
	}
	return len(w.found) > 0
}

// caller names the goroutine and the product function that uses the pool; the
// site is empty when a test does.
func caller() (goroutine, site string) {
	head := make([]byte, 64)
	goroutine = strings.Fields(string(head[:runtime.Stack(head, false)]))[1]
	pcs := make([]uintptr, 48)
	frames := runtime.CallersFrames(pcs[:runtime.Callers(3, pcs)])
	for {
		f, more := frames.Next()
		switch {
		case strings.HasSuffix(f.File, "_test.go"), strings.Contains(f.File, "/internal/testutil/") && !strings.HasSuffix(f.File, "/oneconn.go"):
			return goroutine, ""
		case strings.Contains(f.Function, "mnema-xyz/talk") && !strings.HasSuffix(f.File, "/oneconn.go"):
			name := f.Function[strings.LastIndex(f.Function, "/")+1:]
			file := f.File[strings.LastIndex(f.File, "/internal/")+1:]
			return goroutine, fmt.Sprintf("%s (%s:%d)", name, file, f.Line)
		}
		if !more {
			return goroutine, ""
		}
	}
}
