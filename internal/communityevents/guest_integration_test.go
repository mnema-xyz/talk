//go:build integration

package communityevents

import (
	"context"
	"slices"
	"testing"

	"github.com/mnema-xyz/talk/v4/internal/perm"
)

func TestAGuestIsNotAmongThoseToldAboutEvents(t *testing.T) {
	ctx := context.Background()
	f := newRosterFixture(t)
	anna, guest := f.user(t, "anna", "user"), perm.NewGuestID()
	if _, err := f.p.Exec(ctx, `INSERT INTO users (id, username, display_name, password_hash, is_guest) VALUES ($1, 'guest-1a2b', 'Max', '!guest', TRUE)`, guest); err != nil {
		t.Fatal(err)
	}
	ids, err := f.s.memberIDs(ctx)
	if err != nil || !slices.Contains(ids, anna.ID) || slices.Contains(ids, guest) {
		t.Fatalf("told: %v, %v", ids, err)
	}
}
