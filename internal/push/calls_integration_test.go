//go:build integration

package push

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/metrics"
)

// conversation is a direct message conversation with number as its own.
func (e *env) conversation(number int, a, b member) uuid.UUID {
	e.t.Helper()
	dm := e.perms.DM(a.id, b.id)
	e.exec(`INSERT INTO channels (id, number, name, type) OVERRIDING SYSTEM VALUE VALUES ($1, $2, '', 'dm')`, dm, number)
	return dm
}

func callFrom(author member, dm uuid.UUID) core.Message {
	m, talk := message(author, dm, ""), uuid.New()
	m.Embeds = []core.Embed{{Title: "Talk", TalkID: &talk}}
	return m
}

// titles are the titles of what the member's own browser was sent, in order.
func (e *env) titles(m member) (out []string) {
	for _, r := range e.requestsTo("/device/" + m.name) {
		out = append(out, e.content(m, r).Title)
	}
	return out
}

func (e *env) silentDevices(m member, n int) {
	for i := range n {
		e.subscribe(m, fmt.Sprintf("/slow/%s/%d", m.name, i))
	}
}

// silentSends counts the pushes that went to silent devices.
func (e *env) silentSends() (n int) {
	for _, r := range e.push.requests() {
		if strings.HasPrefix(r.path, "/slow/") {
			n++
		}
	}
	return n
}

const calling = "Display alice is calling you"

// A call rings for 45 s: neither the member's silent devices nor those of
// others, nor messages that already wait, may hold it up.
func TestACallThatRingsGoesOutAtOnce(t *testing.T) {
	e := newEnv(t, http.StatusCreated)
	alice, bob := e.member("alice"), e.member("bob")
	// Bob's silent devices come first in every round of pushes.
	e.exec(`DELETE FROM push_subscriptions WHERE user_id = $1`, bob.id)
	e.silentDevices(bob, 9)
	e.subscribe(bob, "/device/bob")
	mentioned := []member{bob}
	for i := range sendWorkers / memberSenders {
		m := e.member(fmt.Sprintf("other%d", i))
		e.silentDevices(m, 9)
		mentioned = append(mentioned, m)
	}
	dm := e.conversation(-1, alice, bob)
	for range 3 {
		e.publish(message(alice, e.general, "busy", mentioned...))
	}
	e.publish(message(alice, dm, "are you there?"))
	waitFor(t, func() bool { return e.silentSends() >= sendWorkers }, "every sender to be busy with a silent device")
	start := time.Now()
	e.publish(callFrom(alice, dm))
	waitFor(t, func() bool { return slices.Contains(e.titles(bob), calling) }, "the call to reach bob's working device")
	t.Logf("the call took %s", time.Since(start))
}

// A device shows one notification per conversation, so an older message sent
// after the call would hide it.
func TestAMessageThatWaitedDoesNotHideTheCall(t *testing.T) {
	e := newEnv(t, http.StatusServiceUnavailable)
	e.svc.RetryWait = 300 * time.Millisecond
	alice, bob := e.member("alice"), e.member("bob")
	dm := e.conversation(-1, alice, bob)
	e.publish(message(alice, dm, "are you there?"))
	waitFor(t, func() bool { return e.waiting(e.svc.jobs) == 1 }, "the message to wait for its retry")
	e.push.status.Store(http.StatusCreated)
	e.publish(callFrom(alice, dm))
	waitFor(t, func() bool { return slices.Contains(e.titles(bob), calling) }, "the call")
	time.Sleep(2 * e.svc.RetryWait)
	if got := e.titles(bob); got[len(got)-1] != calling {
		t.Fatalf("bob's device was sent %q, want the call last", got)
	}
}

// Once a call is missed, a late "is calling you" would be wrong.
func TestAMissedCallEndsTheCallsRetry(t *testing.T) {
	e := newEnv(t, http.StatusServiceUnavailable)
	e.svc.RetryWait = 300 * time.Millisecond
	alice, bob := e.member("alice"), e.member("bob")
	dm := e.conversation(-1, alice, bob)
	e.publish(callFrom(alice, dm))
	waitFor(t, func() bool { return e.waiting(e.svc.calls) == 1 }, "the call to wait for its retry")
	e.push.status.Store(http.StatusCreated)
	missed := message(alice, dm, "")
	missed.Embeds = []core.Embed{{Call: callMissed}}
	e.publish(missed)
	e.pushedTo("/device/bob", 2)
	time.Sleep(2 * e.svc.RetryWait)
	if got := e.titles(bob); len(got) != 2 || got[1] != "Missed call from Display alice" {
		t.Fatalf("bob's device was sent %q, want the missed call last", got)
	}
}

func (e *env) waiting(q *sendQueue) int {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.size
}

// A member has to turn push on again by hand, so an outage of the push
// service, however many messages fall into it, ends no subscription.
func TestAnOutageOfThePushServiceEndsNoSubscription(t *testing.T) {
	for name, outage := range map[string]struct {
		outcome Outcome
		begin   func(*env)
	}{
		"it refuses":         {Retry, func(e *env) { e.push.status.Store(http.StatusServiceUnavailable) }},
		"it does not answer": {Failed, func(e *env) { e.push.Close() }},
	} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t, http.StatusCreated)
			alice, bob := e.member("alice"), e.member("bob")
			outage.begin(e)
			count := metrics.PushDeliveries.With(string(outage.outcome))
			for i := range maxFailures + 2 {
				before := count.Load()
				e.publish(message(alice, e.general, "again", bob))
				waitFor(t, func() bool { return count.Load() > before }, "the push to fail")
				settle()
				if countSubscriptions(e, bob.id) != 1 {
					t.Fatalf("the subscription is gone after %d pushes in one outage", i+1)
				}
			}
			if n := failuresOf(e, bob.id); n != 1 {
				t.Errorf("the outage counts %d times, want once", n)
			}
		})
	}
}
