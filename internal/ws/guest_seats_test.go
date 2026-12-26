package ws

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

func TestGuestsTakeNoSeatFromAMember(t *testing.T) {
	member, former := uuid.New(), perm.NewGuestID()
	snap := perm.NewSnapshot(perm.State{FormerGuests: map[uuid.UUID]bool{former: true}}, time.Now())
	room := func(guests, members, formerGuests int) map[uuid.UUID]auth.User {
		out := map[uuid.UUID]auth.User{}
		for range guests {
			out[perm.NewGuestID()] = auth.User{}
		}
		for range members {
			out[uuid.New()] = auth.User{}
		}
		if formerGuests > 0 {
			out[former] = auth.User{}
		}
		return out
	}
	for _, tc := range []struct {
		name string
		who  uuid.UUID
		room map[uuid.UUID]auth.User
		full bool
	}{
		{"a member finds four guests and one member in a Talk for five", member, room(4, 1, 0), false},
		{"a member finds five guests", member, room(5, 0, 0), false},
		{"a member finds five members", member, room(0, 5, 0), true},
		{"a member finds four members and a former guest", member, room(3, 4, 1), true},
		{"a guest finds four guests and one member", perm.NewGuestID(), room(4, 1, 0), true},
		{"a guest finds one seat left", perm.NewGuestID(), room(2, 2, 0), false},
	} {
		if got := (seatLimit{user: tc.who, max: 5, snap: snap}).full(tc.room); got != tc.full {
			t.Errorf("%s: full = %v", tc.name, got)
		}
	}
	if !(seatLimit{user: member, max: 5}).full(room(5, 0, 0)) {
		t.Error("without the permission state everybody counts")
	}
}
