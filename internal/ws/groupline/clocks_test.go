package groupline

import (
	"fmt"
	"testing"
	"time"
)

// When the clocks of rules 4 to 7 start, stop and start anew.

func TestAPackageWaitsLongerWhileOthersAreLetIn(t *testing.T) {
	k := grouped(t, "anna", "ben")
	k.enter("cleo", nil)
	k.enter("dora", nil)
	k.wait(8*time.Second, "anna", "ben", "cleo", "dora")
	k.taken("anna", k.letIn("dora"))
	k.prove("dora")
	k.wait(VainAfter-time.Second, "anna", "ben", "cleo", "dora")
	if k.line.seatOf(user("cleo")).pkg == nil {
		t.Error("dropped although the group lets members in")
	}
	k.wait(time.Second, "anna", "ben", "cleo", "dora")
	if k.line.seatOf(user("cleo")).pkg != nil {
		t.Error("nobody was let in for ten seconds, and the package still waits")
	}
}

func TestAPackageNobodyCanUseIsDroppedAlsoWhileOthersComeAndGo(t *testing.T) {
	k := grouped(t, "anna", "ben")
	awake := []string{"anna", "ben", "mallory"}
	k.enter("mallory", nil)
	waits := func() bool { return k.line.seatOf(user("mallory")).pkg != nil }
	comesAndGoes := func(i int) {
		page := fmt.Sprint("newcomer ", i)
		k.enter(page, nil)
		k.taken("anna", k.letIn(page))
		k.prove("ben")
		k.prove(page)
		k.gone(page)
		k.taken("anna", k.removes(page))
		k.prove("ben")
	}
	for i := range 4 { // one every five seconds
		if !waits() {
			t.Fatalf("dropped after %d seconds", 5*i)
		}
		comesAndGoes(i)
		k.wait(4500*time.Millisecond, awake...)
		if i < 3 {
			k.wait(500*time.Millisecond, awake...)
		}
	}
	if !waits() {
		t.Fatal("dropped before 20 seconds were over")
	}

	k.wait(500*time.Millisecond, awake...)

	if waits() || len(k.told("mallory", KindLater)) != 1 {
		t.Errorf("after 20 seconds it still waits; mallory was told %s", asJSON(t, k.out))
	}
	if !k.line.live {
		t.Error("that cost the others their group")
	}
}

func TestTheNextGroupHasItsOwnTenSeconds(t *testing.T) {
	k := grouped(t, "anna")
	k.enter("ben", nil)
	k.enter("cleo", nil)
	k.wait(VainAfter, "anna", "ben", "cleo")
	if k.line.live {
		t.Fatal("the group of anna goes on")
	}
	k.taken("ben", Commit{Next: proof("a new group")})
	if k.wait(VainAfter-time.Second, "anna", "ben", "cleo"); !k.line.live {
		t.Error("the new group pays for the time of the old one")
	}
}

func TestAMemberBackInTheGroupWaitsNoMore(t *testing.T) {
	k := grouped(t, "anna")
	k.enter("ben", nil)
	k.taken("anna", k.letIn("ben"))
	state := k.line.current()
	k.enter("ben", &state)
	k.gone("anna")
	if k.wait(2*VainAfter, "ben"); !k.line.live {
		t.Error("ben holds the group, and it was given up because ben waits")
	}
}

func TestTheLeadHasTheFirstTryWithEachPackage(t *testing.T) {
	// Else a member that spoilt one try could be first with every package after it: whoever is kept out waits longer and longer.
	k := grouped(t, "mallory", "ben", "cleo")
	awake := []string{"mallory", "ben", "cleo", "dora"}
	k.enter("dora", nil)
	k.wait(TurnAfter-100*time.Millisecond, awake...)
	k.taken("mallory", k.letIn("dora"))
	k.prove("ben")
	k.prove("cleo")
	k.send("dora", KindComplain, Complain{Number: k.line.number})
	k.send("dora", KindOffer, Offer{Package: pack("dora")})
	k.wantLead("ben", "dora complained about mallory")
	again := withRemoves(k.letIn("dora"), "dora")
	k.refused("mallory", again, NotLead)
	k.wait(TurnAfter-100*time.Millisecond, awake...)
	k.refused("mallory", again, NotLead)
	k.wait(100*time.Millisecond, awake...)
	k.taken("cleo", again)
}

func TestOverdueWorkDoesNotHurryAPackageInTheSameCommit(t *testing.T) {
	// Else a few members who sit there with old keys give a friend the first try with each package of a newcomer.
	k := grouped(t, "anna", "ben", "cleo")
	awake := []string{"anna", "ben", "cleo", "dora", "erik"}
	k.send("cleo", KindOffer, Offer{Package: pack("cleo")})
	k.enter("dora", nil)
	k.wait(TurnAfter-time.Second, awake...)
	k.enter("erik", nil)
	k.wait(time.Second, awake...)
	k.refused("ben", withRemoves(k.letIn("cleo", "dora", "erik"), "cleo"), NotLead)
	k.refused("ben", withRemoves(k.letIn("erik"), "cleo"), NotLead)
	k.taken("ben", withRemoves(k.letIn("cleo", "dora"), "cleo"))
	k.wantLead("ben", "who did the work leads")
	k.taken("ben", k.letIn("erik"))
}

func TestANewConnectionBringsANewPackageAndSoStartsTheClockAnew(t *testing.T) {
	k := grouped(t, "anna", "ben")
	k.enter("cleo", nil)
	k.wait(3*time.Second, "anna", "ben", "cleo")
	k.enter("cleo", nil)
	k.wait(3*time.Second, "anna", "ben", "cleo")
	k.refused("ben", k.letIn("cleo"), NotLead)
	k.wait(TurnAfter-3*time.Second, "anna", "ben", "cleo")
	k.taken("ben", k.letIn("cleo"))
}

func TestProposingAgainDoesNotStartTheClockAnew(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	for range 6 {
		k.send("cleo", KindPropose, Propose{Number: k.line.number, Proposal: []byte("update")})
		k.wait(time.Second, "anna", "ben", "cleo")
	}
	c := k.from()
	c.Renews = users("cleo")
	k.taken("ben", c)
}

func TestTheClockOfAMissingGroupStartsWhenItEnds(t *testing.T) {
	k := newTalk(t, "anna", "ben", "cleo")
	k.wait(TurnAfter, "anna", "ben", "cleo")
	k.taken("anna", Commit{Next: proof("founded")})
	k.gone("anna")
	k.refused("cleo", Commit{Next: proof("mine")}, NotLead)
	k.wait(TurnAfter, "ben", "cleo")
	k.taken("cleo", Commit{Next: proof("mine")})
}

func TestTheClockOfWhoLeftRunsOnUntilTheMemberIsBackOnTheLine(t *testing.T) {
	// Else two members keep an old key in the group: one leads and does nothing, the other comes and goes.
	k := grouped(t, "anna", "ben", "cleo")
	k.gone("cleo")
	k.wait(2*time.Second, "anna", "ben")
	state := k.line.current()
	k.enter("cleo", &state) // in time, and on the line again
	k.gone("cleo")
	k.wait(3*time.Second, "anna", "ben")
	k.enter("cleo", nil) // it waits to be let in
	k.wait(time.Second, "anna", "ben", "cleo")
	k.gone("cleo")
	k.refused("ben", k.removes("cleo"), NotLead)
	k.wait(time.Second, "anna", "ben")
	k.taken("ben", k.removes("cleo"))
}

func TestWhoeverProvedTheStateKeepsTheGroupAlsoWhenTheCommitDidNotConcernThem(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	k.lose("cleo")
	k.taken("anna", k.from())
	state := k.line.current()
	k.enter("cleo", &state)
	k.send("ben", KindComplain, Complain{Number: state.Number})
	if !k.line.live {
		t.Error("cleo holds the state, and the group was given up")
	}
}

// triesLeft counts and uses them up.
func triesLeft(k *talk, page string) (n int) {
	for k.line.asking.pay(k.now, user(page)) == 0 {
		n++
	}
	return n
}

func TestTriesGivenBackDoNotPileUp(t *testing.T) {
	k := newTalk(t)
	a, ben := allowance{}, user("ben")
	k.line.asking = a
	a.pay(k.now, ben)
	for range 10 {
		a.refund(ben)
	}
	if n := triesLeft(k, "ben"); n != AskAtOnce {
		t.Errorf("%d tries, want %d", n, AskAtOnce)
	}
}

func TestTheNextLeadHasItsOwnFiveSeconds(t *testing.T) {
	k := grouped(t, "anna")
	for _, page := range []string{"ben", "cleo", "dora"} {
		k.enter(page, nil)
	}
	k.wait(VainAfter, "anna", "ben", "cleo", "dora")
	k.taken("ben", withAdds(Commit{Next: proof("a new group")}, "cleo"))
	k.prove("cleo")
	k.refused("cleo", k.letIn("dora"), NotLead)
	k.taken("ben", k.letIn("dora"))
}

func TestAMessageWithAPlaceThatHasChangedInformsNobody(t *testing.T) {
	k := grouped(t, "anna", "ben")
	stale := k.line.tellSeat(k.line.seatOf(user("ben")), SeatHere, nil)
	k.line.lead = k.line.seatOf(user("ben"))
	out := k.line.finish([]Out{stale})
	if last := out[len(out)-1]; len(out) != 2 || len(last.To) != 2 || *last.Message.(Lead).Lead != user("ben") {
		t.Errorf("got %s", asJSON(t, out))
	}
}

func TestTheGroupIsNotGivenUpBeforeAnybodyCouldProveTheNextState(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	awake := []string{"anna", "ben", "cleo", "dora"}
	k.enter("dora", nil)
	for range AskAtOnce {
		k.offers("dora") // the last one is not kept, so dora waits without a package
	}
	k.wait(AskEvery-time.Second, awake...)
	k.gone("cleo")
	k.taken("anna", k.removes("cleo"))
	k.wait(500*time.Millisecond, awake...) // before any proof is here
	if !k.line.live {
		t.Fatal("the group was given up although its members only had no time to prove the state")
	}
	k.prove("ben")
	if k.wait(time.Minute, awake...); !k.line.live {
		t.Error("the group was given up")
	}
}

func TestComplainingAndProvingInTurnGainsNothing(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo", "dora")
	state := k.line.current()
	for range 5 {
		k.send("dora", KindComplain, Complain{Number: state.Number})
		k.send("dora", KindProof, Prove{State: state})
		k.wantLead("ben", "it follows anna, who made the commit")
	}
	if n := triesLeft(k, "dora"); n != AskAtOnce-1 {
		t.Errorf("dora has %d tries, want %d", n, AskAtOnce-1)
	}
	k.gone("ben")
	k.gone("cleo")
	k.wantLead("anna", "dora stands behind everybody")
}

func TestOtherCommitsDoNotStopTheClockOfARenewal(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	awake := []string{"anna", "ben", "cleo"}
	ask := func() { k.send("cleo", KindPropose, Propose{Number: k.line.number, Proposal: []byte("update")}) }
	ask()
	for i := range 3 { // the lead does other work and leaves this one out
		k.wait(2*time.Second, awake...)
		page := fmt.Sprint("newcomer ", i)
		k.enter(page, nil)
		k.taken("anna", k.letIn(page))
		k.prove("cleo")
		k.prove("ben")
		ask()
	}
	c := k.from()
	c.Renews = users("cleo")
	k.taken("ben", c)
	k.prove("cleo")
	k.prove("anna")
	ask()
	k.wait(RenewEvery, awake...)
	ask()
	c = k.from()
	c.Renews = users("cleo")
	k.refused("anna", c, NotLead) // done once, and so the clock starts anew
}

func TestTheFirstProofOfAnotherMemberGivesThoseWhoWaitMoreTime(t *testing.T) {
	k := grouped(t, "anna")
	k.enter("ben", nil)
	k.enter("cleo", nil)
	k.wait(VainAfter-time.Second, "anna", "ben", "cleo")
	k.taken("anna", k.letIn("ben"))
	k.prove("ben")
	k.wait(VainAfter-time.Second, "anna", "ben", "cleo")
	if k.line.seatOf(user("cleo")).pkg == nil {
		t.Error("dropped although the group has just let somebody in")
	}
}

func (k *talk) proposes(page string) {
	k.send(page, KindPropose, Propose{Number: k.line.number, Proposal: []byte("update")})
}

func (k *talk) renews(page string) Commit {
	c := k.from()
	c.Renews = users(page)
	return c
}

func TestTheClockOfARenewalSurvivesANewConnection(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	k.proposes("cleo")
	k.wait(4*time.Second, "anna", "ben", "cleo")
	state := k.line.current()
	k.lose("cleo")
	k.enter("cleo", &state)
	k.proposes("cleo")
	k.wait(time.Second, "anna", "ben", "cleo")
	k.taken("ben", k.renews("cleo"))
}

// The proposal of an earlier state is void. To name its member is no work that
// others could do in the place of the lead.
func TestARenewalWithoutAProposalInThisStateIsNoWork(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	k.proposes("cleo")
	k.enter("dora", nil)
	k.taken("anna", k.letIn("dora"))
	k.proveAll()
	k.wait(TurnAfter, "anna", "ben", "cleo", "dora")

	k.refused("ben", k.renews("cleo"), NotLead)
}

// The group still has the key of a member that asks to be let in anew. Only the
// new one counts.
func TestAMemberOffTheLineCannotRenewItsOldKey(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	k.send("cleo", KindOffer, Offer{Package: pack("cleo")})

	if k.proposes("cleo"); len(k.out) != 0 {
		t.Errorf("the proposal was passed on: %s", asJSON(t, k.out))
	}
}

func TestTheClockOfARenewalEndsWithTheOldKey(t *testing.T) {
	for name, renewed := range map[string]func(*talk){
		"the member commits itself": func(k *talk) {
			k.gone("dora")
			k.wait(TurnAfter, "anna", "ben", "cleo")
			k.taken("cleo", k.removes("dora"))
			k.taken("cleo", k.letInAgain("anna"))
		},
		"the member is let in again": func(k *talk) {
			k.send("cleo", KindComplain, Complain{Number: k.line.number})
			k.send("cleo", KindOffer, Offer{Package: pack("cleo")})
			k.taken(k.leads(), withRemoves(k.letIn("cleo"), "cleo"))
			k.prove("cleo")
		},
	} {
		t.Run(name, func(t *testing.T) {
			k := grouped(t, "anna", "ben", "cleo", "dora")
			k.proposes("cleo")
			k.wait(TurnAfter, "anna", "ben", "cleo", "dora")
			renewed(k)
			k.proposes("cleo")
			for _, page := range []string{"anna", "ben"} {
				if s := k.line.seatOf(user(page)); s.onLine() && k.leads() != page {
					k.refused(page, k.renews("cleo"), NotLead)
				}
			}
		})
	}
}

// letInAgain is the commit after a member asked anew.
func (k *talk) letInAgain(page string) Commit {
	k.send(page, KindOffer, Offer{Package: pack(page)})
	return withRemoves(k.letIn(page), page)
}

func TestAPackageHasItsOwnTenSecondsHoweverLongItsMemberHasWaited(t *testing.T) {
	// Else who had to wait for its next try would lose each package before anybody can use it, for good.
	k := grouped(t, "anna", "ben")
	awake := []string{"anna", "ben", "cleo"}
	k.enter("cleo", nil)
	for range AskAtOnce {
		k.offers("cleo")
	}
	k.wait(AskEvery, awake...)
	if kept, _ := k.offers("cleo"); !kept {
		t.Fatal("cleo cannot ask")
	}
	k.wait(VainAfter-time.Second, awake...)
	if k.line.seatOf(user("cleo")).pkg == nil {
		t.Error("the package was dropped before its time")
	}
	k.wait(time.Second, awake...)
	if k.line.seatOf(user("cleo")).pkg != nil {
		t.Error("the package was not dropped")
	}
}

func TestMembersWithoutAKeyAreCounted(t *testing.T) {
	awake := []string{"anna", "ben", "cleo"}
	without := func(k *talk) int { return k.line.WithoutKey(k.now, 30*time.Second) }
	k := grouped(t, "anna", "ben")
	k.enter("cleo", nil)
	k.wait(29*time.Second, awake...)
	if n := without(k); n != 0 {
		t.Fatalf("%d after 29 seconds", n)
	}
	// Neither a new connection nor a package that was dropped meanwhile starts the time anew.
	k.enter("cleo", nil)
	k.wait(time.Second, awake...)
	if n := without(k); n != 1 {
		t.Fatalf("%d members without a key, cleo waits for 30 seconds", n)
	}
	k.taken("anna", k.letIn("cleo"))
	if n := without(k); n != 1 {
		t.Errorf("%d: cleo was let in, but has not shown yet that the key is good", n)
	}
	if k.prove("cleo"); without(k) != 0 {
		t.Error("cleo has a key")
	}
	k.wait(time.Minute, awake...)
	k.lose("ben")
	k.wait(time.Minute, "anna", "cleo")
	if n := without(k); n != 0 {
		t.Errorf("%d: who is not there does not count, nor who has the key in a quiet Talk", n)
	}
}
