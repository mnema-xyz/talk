//go:build integration

package push

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v3/internal/httpx"
	"github.com/mnema-xyz/talk/v3/internal/secretbox"
	"github.com/mnema-xyz/talk/v3/internal/testutil"
)

func sub(path string, b browser) newSubscription {
	return newSubscription{endpoint: "https://push.example.com" + path, p256dh: b.p256dh(), auth: b.secret(), label: "Firefox"}
}

func TestVAPIDKeysAreCreatedOnceAndSurviveRestarts(t *testing.T) {
	pool := testutil.DB(t)
	ctx := context.Background()
	if _, err := pool.Exec(ctx, `DELETE FROM push_vapid`); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	keys := make([]Keys, 8)
	for i := range keys {
		wg.Add(1)
		go func() {
			defer wg.Done()
			k, err := LoadKeys(ctx, pool, testBox)
			if err != nil {
				t.Error(err)
			}
			keys[i] = k
		}()
	}
	wg.Wait()
	for _, k := range keys {
		if k != keys[0] || !k.valid() {
			t.Fatalf("servers starting together disagree: %+v vs %+v", k, keys[0])
		}
	}
	again, err := LoadKeys(ctx, pool, testBox)
	if err != nil || again != keys[0] {
		t.Fatalf("a restart changed the key: %v", err)
	}
	var stored string
	if err := pool.QueryRow(ctx, `SELECT private_key FROM push_vapid`).Scan(&stored); err != nil || !strings.HasPrefix(stored, secretbox.Prefix) || strings.Contains(stored, keys[0].Private) {
		t.Fatalf("the private key is not sealed at rest: %q %v", stored, err)
	}
	var rows int
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM push_vapid`).Scan(&rows); err != nil || rows != 1 {
		t.Fatalf("%d key rows, %v", rows, err)
	}
}

// A pair an earlier release stored unsealed is sealed on the next start and
// stays the same key, so no subscription ends.
func TestUnsealedVAPIDKeyIsSealedInPlace(t *testing.T) {
	pool := testutil.DB(t)
	ctx := context.Background()
	good := testKeys(t)
	if _, err := pool.Exec(ctx, `DELETE FROM push_vapid`); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO push_vapid (public_key, private_key) VALUES ($1, $2)`, good.Public, good.Private); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = pool.Exec(ctx, `DELETE FROM push_vapid`) })
	for i := 0; i < 2; i++ {
		k, err := LoadKeys(ctx, pool, testBox)
		if err != nil || k != good {
			t.Fatalf("load %d: %v %v", i, k, err)
		}
	}
	var stored string
	if err := pool.QueryRow(ctx, `SELECT private_key FROM push_vapid`).Scan(&stored); err != nil || !strings.HasPrefix(stored, secretbox.Prefix) || strings.Contains(stored, good.Private) {
		t.Fatalf("not sealed: %q %v", stored, err)
	}
}

func TestMalformedStoredKeysAreAnErrorNotASilentReplacement(t *testing.T) {
	pool := testutil.DB(t)
	ctx := context.Background()
	if _, err := pool.Exec(ctx, `DELETE FROM push_vapid; INSERT INTO push_vapid (public_key, private_key) VALUES ('abc', 'def')`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = pool.Exec(ctx, `DELETE FROM push_vapid`) })
	if _, err := LoadKeys(ctx, pool, testBox); err == nil {
		t.Fatal("malformed keys accepted")
	}
	var public string
	if err := pool.QueryRow(ctx, `SELECT public_key FROM push_vapid`).Scan(&public); err != nil || public != "abc" {
		t.Fatalf("the stored key was replaced: %q %v", public, err)
	}
}

func TestUnreadableSealedKeyStaysInTheDatabase(t *testing.T) {
	pool := testutil.DB(t)
	ctx := context.Background()
	if _, err := pool.Exec(ctx, `DELETE FROM push_vapid`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = pool.Exec(ctx, `DELETE FROM push_vapid`) })
	k, err := LoadKeys(ctx, pool, testBox)
	if err != nil {
		t.Fatal(err)
	}
	var before string
	if err := pool.QueryRow(ctx, `SELECT private_key FROM push_vapid`).Scan(&before); err != nil {
		t.Fatal(err)
	}
	other := &secretbox.Box{DataKey: "another-data-key-0123456789abcdef0"}
	if _, err := LoadKeys(ctx, pool, other); !errors.Is(err, ErrKeyUnreadable) {
		t.Fatalf("want ErrKeyUnreadable, got %v", err)
	}
	var public, after string
	if err := pool.QueryRow(ctx, `SELECT public_key, private_key FROM push_vapid`).Scan(&public, &after); err != nil || public != k.Public || after != before {
		t.Fatalf("the stored pair changed: %q %v", public, err)
	}
	if again, err := LoadKeys(ctx, pool, testBox); err != nil || again != k {
		t.Fatalf("restoring the key did not bring the pair back: %v", err)
	}
}

func TestADeviceBelongsToOneAccountAndMovesWithTheBrowser(t *testing.T) {
	e := newEnv(t, http.StatusCreated)
	alice, bob := e.member("alice"), e.member("bob")
	ctx := context.Background()
	b := newBrowser(t)

	first, err := upsert(ctx, e.pool, alice.id, sub("/shared-browser", b))
	if err != nil || first.Label != "Firefox" || first.Fingerprint != Fingerprint("https://push.example.com/shared-browser") {
		t.Fatalf("%+v, %v", first, err)
	}
	e.exec(`UPDATE push_subscriptions SET failures = 5 WHERE id = $1`, first.ID)
	// Bob signs in on the same browser and turns push on: the device is his now.
	moved, err := upsert(ctx, e.pool, bob.id, sub("/shared-browser", b))
	if err != nil || moved.ID != first.ID {
		t.Fatalf("%+v, %v", moved, err)
	}
	if got, _ := list(ctx, e.pool, alice.id); len(got) != 1 { // her own phone from the fixture only
		t.Fatalf("alice still has %d devices", len(got))
	}
	if n := failuresOf(e, bob.id); n != 0 {
		t.Fatalf("failures %d after registering again", n)
	}
	if got, _ := list(ctx, e.pool, bob.id); len(got) != 2 {
		t.Fatalf("bob has %d devices", len(got))
	}
}

func TestAnAccountCanHaveTenDevicesNotEleven(t *testing.T) {
	e := newEnv(t, http.StatusCreated)
	alice := e.member("alice") // one device already
	ctx := context.Background()
	for i := 1; i < MaxDevices; i++ {
		if _, err := upsert(ctx, e.pool, alice.id, sub("/d"+strconv.Itoa(i), newBrowser(t))); err != nil {
			t.Fatalf("device %d: %v", i+1, err)
		}
	}
	_, err := upsert(ctx, e.pool, alice.id, sub("/one-too-many", newBrowser(t)))
	if ae, ok := httpx.AsAPIError(err); !ok || ae.Status != http.StatusConflict {
		t.Fatalf("eleventh device: %v", err)
	}
	// Registering a device it already has is not a new device.
	if _, err := upsert(ctx, e.pool, alice.id, sub("/d1", newBrowser(t))); err != nil {
		t.Fatalf("refreshing a known device: %v", err)
	}
}

func TestRemovingADeviceNeedsToOwnIt(t *testing.T) {
	e := newEnv(t, http.StatusCreated)
	alice, bob := e.member("alice"), e.member("bob")
	ctx := context.Background()
	aliceDevices, _ := list(ctx, e.pool, alice.id)
	if gone, err := remove(ctx, e.pool, bob.id, aliceDevices[0].ID); err != nil || gone {
		t.Fatalf("bob removed alice's device: %v %v", gone, err)
	}
	if gone, err := remove(ctx, e.pool, alice.id, uuid.New()); err != nil || gone {
		t.Fatalf("an unknown device: %v %v", gone, err)
	}
	if gone, err := remove(ctx, e.pool, alice.id, aliceDevices[0].ID); err != nil || !gone {
		t.Fatalf("alice removing her own: %v %v", gone, err)
	}
}

func TestThePreviewChoiceIsStoredPerAccount(t *testing.T) {
	e := newEnv(t, http.StatusCreated)
	alice, bob := e.member("alice"), e.member("bob")
	ctx := context.Background()
	if on, err := preview(ctx, e.pool, alice.id); err != nil || !on {
		t.Fatalf("default %v %v", on, err)
	}
	if err := setPreview(ctx, e.pool, alice.id, false); err != nil {
		t.Fatal(err)
	}
	if on, _ := preview(ctx, e.pool, alice.id); on {
		t.Fatal("not stored")
	}
	if on, _ := preview(ctx, e.pool, bob.id); !on {
		t.Fatal("bob's choice changed too")
	}
	if on, err := preview(ctx, e.pool, uuid.New()); err != nil || !on {
		t.Fatalf("unknown account: %v %v", on, err)
	}
}

func TestMovingAnEndpointToAnotherAccountIsLogged(t *testing.T) {
	e := newEnv(t, http.StatusCreated)
	alice, bob := e.member("alice"), e.member("bob")
	ctx := context.Background()
	b := newBrowser(t)

	var buf bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, nil)))
	t.Cleanup(func() { slog.SetDefault(old) })

	if _, err := upsert(ctx, e.pool, alice.id, sub("/logged-move", b)); err != nil {
		t.Fatal(err)
	}
	if _, err := upsert(ctx, e.pool, alice.id, sub("/logged-move", b)); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(buf.String(), "moved") {
		t.Fatalf("a re-registration by the same account was logged: %s", buf.String())
	}
	if _, err := upsert(ctx, e.pool, bob.id, sub("/logged-move", b)); err != nil {
		t.Fatal(err)
	}
	out := buf.String()
	if !strings.Contains(out, "moved to another account") || !strings.Contains(out, alice.id.String()) || !strings.Contains(out, bob.id.String()) {
		t.Fatalf("the move was not logged: %q", out)
	}
	if strings.Contains(out, "push.example.com") {
		t.Fatalf("the bearer endpoint URL leaked into the log: %q", out)
	}
}

func TestMovingAnEndpointNeedsTheStoredKeys(t *testing.T) {
	e := newEnv(t, http.StatusCreated)
	alice, bob := e.member("alice"), e.member("bob")
	ctx := context.Background()
	mine, attacker := newBrowser(t), newBrowser(t)

	first, err := upsert(ctx, e.pool, alice.id, sub("/guarded", mine))
	if err != nil {
		t.Fatal(err)
	}
	// Bob knows the endpoint URL but not the keys: refused, alice keeps it.
	_, err = upsert(ctx, e.pool, bob.id, sub("/guarded", attacker))
	ae, ok := httpx.AsAPIError(err)
	if !ok || ae.Status != http.StatusConflict {
		t.Fatalf("want a 409 refusal, got %v", err)
	}
	var owner uuid.UUID
	if err := e.pool.QueryRow(ctx, `SELECT user_id FROM push_subscriptions WHERE id = $1`, first.ID).Scan(&owner); err != nil || owner != alice.id {
		t.Fatalf("owner %v, %v: the endpoint was taken over", owner, err)
	}
	// Right p256dh but wrong auth is refused as well.
	mixed := sub("/guarded", mine)
	mixed.auth = attacker.secret()
	if _, err := upsert(ctx, e.pool, bob.id, mixed); err == nil {
		t.Fatal("a partial key match moved the endpoint")
	}
	// The same browser presenting its own keys may move (covered by the shared-browser test).
	if _, err := upsert(ctx, e.pool, bob.id, sub("/guarded", mine)); err != nil {
		t.Fatalf("legitimate move refused: %v", err)
	}
}
