//go:build integration

package push

import (
	"fmt"
	"net/http"
	"testing"
)

// Devices that never answer cost their own member's pushes, nobody else's.
func TestAMembersSlowDevicesDoNotDelayTheOthers(t *testing.T) {
	e := newEnv(t, http.StatusCreated)
	alice, bob, carol := e.member("alice"), e.member("bob"), e.member("carol")
	for i := range 9 {
		e.subscribe(carol, fmt.Sprintf("/slow/%d", i))
	}
	e.publish(message(alice, e.general, "for carol", carol))
	// The senders carol may have are busy once two of her slow devices wait.
	slow := func() (n int) {
		for i := range 9 {
			n += len(e.requestsTo(fmt.Sprintf("/slow/%d", i)))
		}
		return n
	}
	waitFor(t, func() bool { return slow() >= memberSenders }, "carol's slow devices")
	e.publish(message(alice, e.general, "for bob", bob))
	e.pushedTo("/device/bob", 1)
	if n := slow(); n > memberSenders {
		t.Errorf("%d senders work for one member at once, want %d", n, memberSenders)
	}
}
