//go:build integration

package webhook

import (
	"context"
	"testing"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/testutil"
)

// claimGate makes the claim statement wait at an advisory lock inside the
// database, and lets it commit even when the client cancels it: a cancel that
// arrives after the statement can no longer be stopped. The returned func
// opens the gate.
func (f *fixture) claimGate() (open func()) {
	f.t.Helper()
	ctx := context.Background()
	exec := func(sql string) {
		if _, err := f.p.Exec(ctx, sql); err != nil {
			f.t.Fatal(err)
		}
	}
	exec(`CREATE FUNCTION claim_gate() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			BEGIN
				PERFORM pg_advisory_xact_lock(4242);
			EXCEPTION WHEN query_canceled THEN NULL;
			END;
			RETURN NEW;
		END $$`)
	f.t.Cleanup(func() { exec(`DROP FUNCTION claim_gate() CASCADE`) })
	exec(`CREATE TRIGGER claim_gate BEFORE UPDATE OF claimed_until ON outgoing_queue
		FOR EACH ROW WHEN (NEW.claimed_until IS NOT NULL) EXECUTE FUNCTION claim_gate()`)
	gate, err := f.p.Begin(ctx)
	if err != nil {
		f.t.Fatal(err)
	}
	f.t.Cleanup(func() { _ = gate.Rollback(ctx) })
	if _, err := gate.Exec(ctx, `SELECT pg_advisory_xact_lock(4242)`); err != nil {
		f.t.Fatal(err)
	}
	return func() {
		if err := gate.Rollback(ctx); err != nil {
			f.t.Fatal(err)
		}
	}
}

// A shutdown that catches a claim on its way leaves the row due for the next
// start, not leased to a dispatcher that is gone, and starts no attempt.
func TestShutdownDuringAClaimLeavesTheRowDue(t *testing.T) {
	f := newFixture(t)
	recv := newReceiver(t)
	hook := f.outgoing(recv.URL)
	f.seed(hook.ID, 1)
	open := f.claimGate()

	ctx, stop := context.WithCancel(context.Background())
	d := newTestDispatcher(f.p, loopbackClient(), "test")
	d.PollEvery = 20 * time.Millisecond
	run := make(chan struct{})
	go func() { d.Run(ctx); close(run) }()
	testutil.WaitForLockWaiters(t, f.p, 1)
	stop()
	// A dispatcher that gives the claim up returns now; one that reads it to
	// its end waits for the gate.
	select {
	case <-run:
	case <-time.After(200 * time.Millisecond):
	}
	open()
	select {
	case <-run:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return")
	}

	// FOR UPDATE waits for the claim's transaction, if it is still open.
	var leased bool
	if err := f.p.QueryRow(context.Background(), `SELECT claimed_until IS NOT NULL FROM outgoing_queue WHERE webhook_id = $1 FOR UPDATE`, hook.ID).Scan(&leased); err != nil {
		t.Fatal(err)
	}
	if leased {
		t.Fatal("the row is still leased after the shutdown")
	}
	if n := recv.hits.Load(); n != 0 {
		t.Fatalf("%d attempts started after the shutdown began", n)
	}
}

// After the shutdown began a claimed row is handed back, also when the rate
// limiter has a tick ready at the same moment.
func TestNoAttemptStartsOnceShutdownBegan(t *testing.T) {
	f := newFixture(t)
	hook := f.outgoing("https://hooks.example/x")
	f.seed(hook.ID, 1)
	d := newTestDispatcher(f.p, nil, "test")
	ctx, stop := context.WithCancel(context.Background())
	stop()
	for range 40 { // select picks among ready cases at random
		tick := make(chan time.Time, 1)
		tick <- time.Now()
		if d.paceWork(ctx, f.claim(), tick) {
			t.Fatal("an attempt was let through after the shutdown began")
		}
	}
}

// The limit on a claim belongs to the shutdown: a running dispatcher reads a
// slow claim to its end and delivers, instead of leaving the row leased.
func TestASlowClaimWhileRunningIsDelivered(t *testing.T) {
	f := newFixture(t)
	recv := newReceiver(t)
	hook := f.outgoing(recv.URL)
	f.seed(hook.ID, 1)
	open := f.claimGate()
	shortClaimTimeout(t)

	d := newTestDispatcher(f.p, loopbackClient(), "test")
	d.PollEvery = 20 * time.Millisecond
	f.run(d)
	// The claim has to be older than the limit when the database answers.
	testutil.WaitForLockWaiters(t, f.p, 1)
	time.Sleep(5 * claimTimeout)
	open()
	// waitFor gives up well before the lease of a forgotten row ends.
	waitFor(t, "the delivery of the slowly claimed row", func() bool { return recv.hits.Load() == 1 })
}

// A claim that the database never finishes does not hold the shutdown up for
// longer than the limit.
func TestShutdownGivesUpAHangingClaim(t *testing.T) {
	f := newFixture(t)
	hook := f.outgoing("https://hooks.example/x")
	f.seed(hook.ID, 1)
	f.claimGate() // never opened
	shortClaimTimeout(t)

	ctx, stop := context.WithCancel(context.Background())
	d := newTestDispatcher(f.p, loopbackClient(), "test")
	run := make(chan struct{})
	go func() { d.Run(ctx); close(run) }()
	testutil.WaitForLockWaiters(t, f.p, 1)
	stop()
	select {
	case <-run:
	case <-time.After(5 * time.Second):
		t.Fatal("Run waits for a hanging claim")
	}
}

// shortClaimTimeout must be called before the dispatcher starts, so that its
// cleanup runs after the dispatcher stopped.
func shortClaimTimeout(t *testing.T) {
	old := claimTimeout
	claimTimeout = 100 * time.Millisecond
	t.Cleanup(func() { claimTimeout = old })
}
