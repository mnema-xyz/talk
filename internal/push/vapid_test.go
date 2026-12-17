package push

import (
	"context"
	"errors"
	"fmt"
	"net"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/mnema-xyz/talk/internal/chat/core"
	"github.com/mnema-xyz/talk/internal/secretbox"
	"github.com/mnema-xyz/talk/internal/ssrf"
)

var testBox = &secretbox.Box{DataKey: "test-data-key-0123456789abcdef0123"}

// script is a database that answers each QueryRow and Exec in order.
type script struct {
	rows  []pgx.Row
	execs []error
}

type answer struct {
	keys Keys
	err  error
}

func (a answer) Scan(dest ...any) error {
	if a.err != nil {
		return a.err
	}
	*dest[0].(*string), *dest[1].(*string) = a.keys.Public, a.keys.Private
	return nil
}

func (s *script) QueryRow(context.Context, string, ...any) pgx.Row {
	next := s.rows[0]
	s.rows = s.rows[1:]
	return next
}

func (s *script) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	next := s.execs[0]
	s.execs = s.execs[1:]
	return pgconn.CommandTag{}, next
}

func (s *script) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return nil, errors.New("not scripted")
}

func TestKeysLoadingReportsEveryFailureInsteadOfInventingNewKeys(t *testing.T) {
	good := testKeys(t)
	down := errors.New("connection refused")
	for name, c := range map[string]struct {
		db   *script
		want string
	}{
		"reading fails":            {&script{rows: []pgx.Row{answer{err: down}}}, "read vapid keys"},
		"storing fails":            {&script{rows: []pgx.Row{answer{err: pgx.ErrNoRows}}, execs: []error{down}}, "store vapid keys"},
		"reading back fails":       {&script{rows: []pgx.Row{answer{err: pgx.ErrNoRows}, answer{err: down}}, execs: []error{nil}}, "read vapid keys"},
		"a stored pair is garbled": {&script{rows: []pgx.Row{answer{keys: Keys{Public: "x", Private: "y"}}}}, "malformed"},
	} {
		if _, err := LoadKeys(context.Background(), c.db, testBox); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: %v, want an error about %q", name, err, c.want)
		}
	}
	// A pair an earlier release stored unsealed is read and sealed.
	keys, err := LoadKeys(context.Background(), &script{rows: []pgx.Row{answer{keys: good}}, execs: []error{nil}}, testBox)
	if err != nil || keys != good {
		t.Fatalf("a stored pair: %v %v", keys, err)
	}
	// A sealed pair is read without a write.
	sealed, err := testBox.Seal(secretPurpose, secretOwner, good.Private)
	if err != nil {
		t.Fatal(err)
	}
	keys, err = LoadKeys(context.Background(), &script{rows: []pgx.Row{answer{keys: Keys{Public: good.Public, Private: sealed}}}}, testBox)
	if err != nil || keys != good {
		t.Fatalf("a sealed pair: %v %v", keys, err)
	}
	// A server that loses the race to create the pair uses the winner's.
	keys, err = LoadKeys(context.Background(), &script{rows: []pgx.Row{answer{err: pgx.ErrNoRows}, answer{keys: good}}, execs: []error{nil}}, testBox)
	if err != nil || keys != good {
		t.Fatalf("after creating: %v %v", keys, err)
	}
}

// A sealed key that no configured key opens must not stop the server: the pair
// is replaced (delete, then create) and the new private key is stored.
func TestUnreadableVAPIDKeyIsReplacedNotFatal(t *testing.T) {
	good := testKeys(t)
	sealed, err := testBox.Seal(secretPurpose, secretOwner, good.Private)
	if err != nil {
		t.Fatal(err)
	}
	other := &secretbox.Box{DataKey: "another-data-key-0123456789abcdef0"}
	// read (unreadable), delete, insert, read back.
	db := &script{
		rows:  []pgx.Row{answer{keys: Keys{Public: good.Public, Private: sealed}}, answer{keys: good}},
		execs: []error{nil, nil},
	}
	keys, err := LoadKeys(context.Background(), db, other)
	if err != nil || !keys.valid() {
		t.Fatalf("unreadable pair stopped startup: %v %v", keys, err)
	}
	if len(db.execs) != 0 || len(db.rows) != 0 {
		t.Fatalf("expected delete and insert, left %d execs %d rows", len(db.execs), len(db.rows))
	}
}

// Without DATA_KEY the key is stored as it is and read back, and a key
// derived from JWT_SECRET plays no part.
func TestVAPIDKeyWithoutDataKeyIsPlain(t *testing.T) {
	good := testKeys(t)
	none := &secretbox.Box{}
	got, err := none.Seal(secretPurpose, secretOwner, good.Private)
	if err != nil || got != good.Private {
		t.Fatalf("seal without DATA_KEY: %q %v", got, err)
	}
	keys, err := LoadKeys(context.Background(), &script{rows: []pgx.Row{answer{keys: good}}}, none)
	if err != nil || keys != good {
		t.Fatalf("plain pair: %v %v", keys, err)
	}
}

func TestDeliveryFailuresAreNamedByACodeNotByTheNetworkError(t *testing.T) {
	timeout := &net.DNSError{IsTimeout: true}
	for err, want := range map[error]string{
		fmt.Errorf("post: %w", ssrf.ErrBlocked):          "blocked_address",
		fmt.Errorf("post: %w", ssrf.ErrResolve):          "dns_error",
		fmt.Errorf("post: %w", ssrf.ErrConnect):          "connect_error",
		fmt.Errorf("post: %w", ssrf.ErrBadURL):           "invalid_url",
		fmt.Errorf("post: %w", context.DeadlineExceeded): "timeout",
		timeout:                               "timeout",
		errors.New("tls: handshake failure"):  "tls_error",
		errors.New("x509: unknown authority"): "tls_error",
		errors.New("something else entirely"): "request_error",
	} {
		if got := classifyError(err); got != want {
			t.Errorf("%v: %q, want %q", err, got, want)
		}
	}
}

func TestSenderNameFallsBackToTheUsername(t *testing.T) {
	if got := sender(core.Message{Username: "alice"}); got != "alice" {
		t.Fatalf("%q", got)
	}
	if got := sender(core.Message{Username: "alice", DisplayName: "Alice"}); got != "Alice" {
		t.Fatalf("%q", got)
	}
}
