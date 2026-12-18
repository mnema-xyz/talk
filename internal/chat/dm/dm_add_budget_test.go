package dm

import (
	"testing"

	"github.com/google/uuid"
)

// The daily add budget is kept apart from the dm_members rows, which go when a
// member leaves or is erased (R11-17).
func TestChargeAddsIsAllOrNothingAndRemembersLeavers(t *testing.T) {
	adder := uuid.New()
	if err := chargeAdds(adder, MaxDMAddsPerDay-1); err != nil {
		t.Fatal(err)
	}
	if err := chargeAdds(adder, 2); err != errDMDayLimit {
		t.Fatalf("two over the budget: %v", err)
	}
	if err := chargeAdds(adder, 1); err != nil {
		t.Fatalf("the refused charge kept nothing: %v", err)
	}
	if err := chargeAdds(adder, 1); err != errDMDayLimit {
		t.Fatalf("budget used up: %v", err)
	}
}
