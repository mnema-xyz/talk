//go:build integration

package push

import (
	"fmt"
	"net/http"
	"testing"
	"time"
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
}

// A push service that stops answering leaves many members with a silent
// device at once. Whoever has a device that answers gets every push on it.
func TestSilentDevicesOfManyMembersCostNobodyAPush(t *testing.T) {
	const crowd, messages = 40, 70 // more than any share and the whole queue hold
	e := newEnv(t, http.StatusCreated)
	alice := e.member("alice")
	var told []member
	for i := range crowd + 5 {
		m := e.member(fmt.Sprintf("member%d", i))
		if i < crowd {
			e.silentDevices(m, 1)
		}
		told = append(told, m)
	}
	// Mentions are not held back, so each message is a push of its own.
	for i := range messages {
		e.publish(message(alice, e.general, fmt.Sprint(i), told...))
		time.Sleep(100 * time.Millisecond)
	}
	arrived := func() map[string]int {
		n := map[string]int{}
		for _, r := range e.push.requests() {
			n[r.path]++
		}
		return n
	}
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) && len(short(arrived(), told, messages)) > 0 {
		time.Sleep(50 * time.Millisecond)
	}
	if missing := short(arrived(), told, messages); len(missing) > 0 {
		t.Fatalf("%d of %d working devices did not get all %d pushes: %v", len(missing), len(told), messages, missing)
	}
}

// short is what the working devices got that were not sent want pushes.
func short(arrived map[string]int, members []member, want int) map[string]int {
	missing := map[string]int{}
	for _, m := range members {
		if n := arrived["/device/"+m.name]; n < want {
			missing[m.name] = n
		}
	}
	return missing
}
