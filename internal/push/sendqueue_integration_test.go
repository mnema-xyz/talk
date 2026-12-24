//go:build integration

package push

import (
	"fmt"
	"net/http"
	"strings"
	"sync"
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

// answers is a push service without a network: it takes every push at once,
// but none to a device below /slow/, and counts them by device.
type answers struct {
	mu  sync.Mutex
	got map[string]int
}

func (a *answers) Do(r *http.Request) (*http.Response, error) {
	if strings.HasPrefix(r.URL.Path, "/slow/") {
		<-r.Context().Done()
		return nil, r.Context().Err()
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	a.got[r.URL.Path]++
	return &http.Response{StatusCode: http.StatusCreated, Body: http.NoBody}, nil
}

// short is what the working devices got that were not sent want pushes.
func (a *answers) short(members []member, want int) map[string]int {
	a.mu.Lock()
	defer a.mu.Unlock()
	missing := map[string]int{}
	for _, m := range members {
		if n := a.got["/device/"+m.name]; n < want {
			missing[m.name] = n
		}
	}
	return missing
}

// A push service that stops answering leaves many members with a silent
// device at once. Whoever has a device that answers gets every push on it.
func TestSilentDevicesOfManyMembersCostNobodyAPush(t *testing.T) {
	const crowd, messages = 30, 20
	e := newEnv(t, http.StatusCreated)
	service := &answers{got: map[string]int{}}
	e.svc.Sender.HTTP = service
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
	}
	// A silent device takes ten seconds for each push.
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) && len(service.short(told, messages)) > 0 {
		time.Sleep(50 * time.Millisecond)
	}
	if missing := service.short(told, messages); len(missing) > 0 {
		t.Fatalf("%d of %d working devices did not get all %d pushes: %v", len(missing), len(told), messages, missing)
	}
}
