//go:build integration

package talknotice

import (
	"context"
	"errors"
	"os"
	"testing"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/testutil"
	"github.com/mnema-xyz/talk/v4/internal/userdata"
)

func TestMain(m *testing.M) { os.Exit(testutil.Main(m)) }

func seedMember(t *testing.T, p *db.Pool) uuid.UUID {
	t.Helper()
	var id uuid.UUID
	if err := p.QueryRow(context.Background(),
		`INSERT INTO users (username, display_name, password_hash) VALUES ('alice', 'Alice', 'test-only-unused') RETURNING id`,
	).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func TestRingBellTreatsADeletedTalkAsNotFound(t *testing.T) {
	p := testutil.DB(t)
	testutil.Reset(t, p)
	user := seedMember(t, p)

	err := ringBell(context.Background(), p, user, uuid.New(), "UTC", func(uuid.UUID) bool { return true })
	if !errors.Is(err, errTalkNotFound) {
		t.Fatalf("got %v, want %v", err, errTalkNotFound)
	}
}

func TestADatabaseThatWentAwayFailsEveryCallWithoutPanicking(t *testing.T) {
	p := testutil.DB(t)
	pool, err := db.Connect(context.Background(), p.Config().ConnString())
	if err != nil {
		t.Fatal(err)
	}
	pool.Close()

	ctx := context.Background()
	user, ch := uuid.New(), uuid.New()
	if _, err := loadSettings(ctx, pool, user); err == nil {
		t.Error("loadSettings succeeded")
	}
	if _, err := bellsOf(ctx, pool, user); err == nil {
		t.Error("bellsOf succeeded")
	}
	if err := saveMayBeNamed(ctx, pool, user, false); err == nil {
		t.Error("saveMayBeNamed succeeded")
	}
	if _, err := hasOwnBell(ctx, pool, ch); err == nil {
		t.Error("hasOwnBell succeeded")
	}
	if err := ringBell(ctx, pool, user, ch, "UTC", func(uuid.UUID) bool { return true }); err == nil {
		t.Error("ringBell succeeded")
	}
	if err := silenceBell(ctx, pool, user, ch); err == nil {
		t.Error("silenceBell succeeded")
	}
	if _, _, err := export(ctx, pool, user, userdata.Channels{}, 100); err == nil {
		t.Error("export succeeded")
	}
	if _, _, err := resolveTalk(ctx, pool, ch); err == nil {
		t.Error("resolveTalk succeeded")
	}
	if _, err := countableMembers(ctx, pool, []uuid.UUID{user}); err == nil {
		t.Error("countableMembers succeeded")
	}
	if _, err := wasEmptyFor(ctx, pool, ch, nil, DefaultEmptyFor); err == nil {
		t.Error("wasEmptyFor succeeded")
	}
	if _, err := writeOccupied(ctx, pool, ch, nil); err == nil {
		t.Error("writeOccupied succeeded")
	}
	if _, _, err := loadRecipient(ctx, pool, user, ch, nil); err == nil {
		t.Error("loadRecipient succeeded")
	}
	if _, _, err := loadBellTalk(ctx, pool, ch); err == nil {
		t.Error("loadBellTalk succeeded")
	}
	if _, err := visibleWaitingNames(ctx, pool, user, []uuid.UUID{uuid.New()}); err == nil {
		t.Error("visibleWaitingNames succeeded")
	}
	if _, err := starterMayStart(ctx, pool, user, nil); err == nil {
		t.Error("starterMayStart succeeded")
	}
	if _, err := belledMembers(ctx, pool, ch); err == nil {
		t.Error("belledMembers succeeded")
	}
	if _, err := claimStarter(ctx, pool, user, nil); err == nil {
		t.Error("claimStarter succeeded")
	}
	if _, err := claimRecipient(ctx, pool, user, ch, nil); err == nil {
		t.Error("claimRecipient succeeded")
	}
}

func saveMayBeNamed(ctx context.Context, q db.Querier, user uuid.UUID, may bool) error {
	return saveSettings(ctx, q, user, SettingsInput{MayBeNamed: &may})
}
