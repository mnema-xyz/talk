//go:build integration

package chat

import (
	"context"
	"errors"
	"fmt"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v3/internal/chat/dm"
)

// A group start whose transaction fails after the daily add budget was charged
// gives the charge back: nothing was created, so nothing is used up.
func TestFailedGroupStartsDoNotUseUpTheDailyAddBudget(t *testing.T) {
	f := newChatFixture(t)
	ctx := context.Background()
	var others []uuid.UUID
	for i := 0; i < dm.MaxDMMembers-1; i++ {
		others = append(others, newMember(t, f, fmt.Sprintf("refund_%d", i)))
	}
	failing := errors.New("read failed")
	for range 5 { // 5 x 9 would be more than the budget of a day
		_, _, err := dm.CreateDM(ctx, f.p, dm.NewDM{Creator: f.u.ID, Others: others,
			Load: func(pgx.Tx, uuid.UUID) error { return failing }})
		if !errors.Is(err, failing) {
			t.Fatalf("start: %v", err)
		}
	}
	if _, created, err := dm.CreateDM(ctx, f.p, dm.NewDM{Creator: f.u.ID, Others: others}); err != nil || !created {
		t.Fatalf("a real group start after the failed ones: %v %v", created, err)
	}
}
