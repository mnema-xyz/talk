//go:build integration

package webhook

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/mnema-xyz/talk/v4/internal/secretbox"
)

// signatureServer records the X-Mnema-Signature of the last request.
func signatureServer(t *testing.T) (url string, last func() string) {
	t.Helper()
	var mu sync.Mutex
	var sig string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		sig = r.Header.Get("X-Mnema-Signature")
		mu.Unlock()
	}))
	t.Cleanup(srv.Close)
	return srv.URL, func() string { mu.Lock(); defer mu.Unlock(); return sig }
}

func storedSecret(t *testing.T, f *fixture, rec *outgoingRec) string {
	t.Helper()
	var s string
	if err := f.p.QueryRow(context.Background(), `SELECT secret FROM outgoing_webhooks WHERE id = $1`, rec.ID).Scan(&s); err != nil {
		t.Fatal(err)
	}
	return s
}

// The signing secret is shown once and never stored as it is, yet signs.
func TestOutgoingSecretIsSealedAtRest(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	rec, secret, err := createOutgoing(ctx, f.p, testBox, f.ch, f.owner.ID, "hook", "https://hooks.example/x", []string{EventMessageCreate})
	if err != nil {
		t.Fatal(err)
	}
	stored := storedSecret(t, f, rec)
	if !strings.HasPrefix(stored, secretbox.Prefix) || strings.Contains(stored, secret) {
		t.Fatalf("stored secret is not sealed: %q", stored)
	}
	rotated, err := rotateSecret(ctx, f.p, testBox, rec.ID)
	if err != nil {
		t.Fatal(err)
	}
	if s := storedSecret(t, f, rec); !strings.HasPrefix(s, secretbox.Prefix) || strings.Contains(s, rotated) {
		t.Fatalf("rotated secret is not sealed: %q", s)
	}
}

// A row from before sealing keeps signing, and ResealOutgoing seals it
// without changing the secret receivers hold.
func TestOutgoingLegacyPlainSecretStillSignsAndIsResealed(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	url, last := signatureServer(t)
	rec := f.outgoing(url)
	const legacy = "whsec_legacyplaintext"
	if _, err := f.p.Exec(ctx, `UPDATE outgoing_webhooks SET secret = $2 WHERE id = $1`, rec.ID, legacy); err != nil {
		t.Fatal(err)
	}
	d := newTestDispatcher(f.p, loopbackClient(), "test")
	check := func(when string) {
		t.Helper()
		cur, err := getOutgoing(ctx, f.p, rec.ID)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := d.SendTest(ctx, cur); err != nil {
			t.Fatal(err)
		}
		secret, err := openSecret(testBox, cur)
		if err != nil || secret != legacy {
			t.Fatalf("%s: secret %q %v", when, secret, err)
		}
		if last() == "" {
			t.Fatalf("%s: no signature sent", when)
		}
	}
	check("before")
	n, failed, err := ResealOutgoing(ctx, f.p, testBox)
	if err != nil || n != 1 || failed != 0 {
		t.Fatalf("reseal: %d %d %v", n, failed, err)
	}
	if s := storedSecret(t, f, rec); !strings.HasPrefix(s, secretbox.Prefix) || strings.Contains(s, legacy) {
		t.Fatalf("still unsealed: %q", s)
	}
	check("after")
	if n, _, _ := ResealOutgoing(ctx, f.p, testBox); n != 0 {
		t.Fatalf("second run changed %d rows", n)
	}
}

// Without the key a sealed secret cannot sign: the delivery fails with a code
// of its own instead of sending a signature made with a wrong secret.
func TestOutgoingUnreadableSecretDoesNotSend(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	url, last := signatureServer(t)
	rec := f.outgoing(url)
	d := newTestDispatcher(f.p, loopbackClient(), "test")
	d.Box = &secretbox.Box{DataKey: "a-different-data-key-0123456789abcdef"}
	cur, err := getOutgoing(ctx, f.p, rec.ID)
	if err != nil {
		t.Fatal(err)
	}
	del, err := d.SendTest(ctx, cur)
	if err != nil {
		t.Fatal(err)
	}
	if del.Success || del.Error == nil || *del.Error != "secret_unreadable" || last() != "" {
		t.Fatalf("delivery %+v, signature %q", del, last())
	}
}

// Without DATA_KEY the secret is stored as it is (no key derived from
// JWT_SECRET), still signs, and ResealOutgoing leaves it alone.
func TestOutgoingSecretWithoutDataKeyIsPlainAndSigns(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	url, last := signatureServer(t)
	none := &secretbox.Box{}
	rec, secret, err := createOutgoing(ctx, f.p, none, f.ch, f.owner.ID, "hook", url, []string{EventMessageCreate})
	if err != nil {
		t.Fatal(err)
	}
	if stored := storedSecret(t, f, rec); stored != secret {
		t.Fatalf("stored %q, want the plain secret", stored)
	}
	if n, failed, err := ResealOutgoing(ctx, f.p, none); err != nil || n != 0 || failed != 0 {
		t.Fatalf("reseal: %d %d %v", n, failed, err)
	}
	d := newTestDispatcher(f.p, loopbackClient(), "test")
	d.Box = none
	cur, err := getOutgoing(ctx, f.p, rec.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := d.SendTest(ctx, cur); err != nil || last() == "" {
		t.Fatalf("no signature: %v", err)
	}
}
