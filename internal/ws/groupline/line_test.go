package groupline

import (
	"bytes"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/ws/groupline/grouplinetest"
)

// Rule 1: one line.

func TestACommitIsTakenOnlyFromTheCurrentState(t *testing.T) {
	k := grouped(t, "anna", "ben")
	first := k.from()
	late := k.from()
	late.Next = proof("the other one")
	k.taken("anna", first)
	k.refused("anna", late, NotCurrent)
	if k.line.proof != first.Next {
		t.Error("the state is not the one the first commit led to")
	}
}

func TestEverybodyGetsATakenCommitWithTheSameNumber(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	k.enter("dora", nil)
	k.taken("anna", k.letIn("dora"))
	for _, page := range []string{"anna", "ben", "cleo", "dora"} {
		got := k.told(page, KindCommit)
		if len(got) != 1 {
			t.Fatalf("%s got %d commits, want 1", page, len(got))
		}
		c := got[0].(Taken)
		if c.Number != 3 || c.Base != 2 || c.Name != k.line.current().Name() || c.By != user("anna") {
			t.Errorf("%s was told %+v", page, c)
		}
	}
}

func TestAStateThatWasLeftNeverComesBack(t *testing.T) {
	k := grouped(t, "anna", "ben")
	left := k.line.current()
	k.taken("anna", k.from())
	k.now = k.now.Add(RenewEvery)
	again := k.from()
	again.Next = left.Proof // even a commit that says it leads there
	k.taken("anna", again)
	if k.line.isCurrent(left) || left.Name() == k.line.current().Name() {
		t.Error("the state from before is the current one again")
	}
	if k.prove("ben"); k.line.seatOf(user("ben")).standing != proven {
		t.Error("the new state cannot be proved")
	}
	back := k.enter("ben", &left)
	if r := back[0].Message.(Room); len(r.Seats[1].Package) == 0 {
		t.Error("a page that holds the state from before does not wait to be let in")
	}
}

func TestNumbersGoOnWhenAGroupHasEnded(t *testing.T) {
	k := grouped(t, "anna", "ben")
	k.enter("cleo", nil)
	k.gone("anna")
	k.gone("ben")
	if p := k.line.place(); p.Number != 0 || k.leads() != "cleo" {
		t.Fatalf("nobody holds the group, but the place is %+v", p)
	}
	k.taken("cleo", Commit{Next: proof("founded")})
	if n := k.line.place().Number; n != 3 {
		t.Errorf("the new group begins at %d, want 3", n)
	}
}

func TestAGroupLivesAsLongAsAHeldSeatIsOnTheLine(t *testing.T) {
	k := grouped(t, "anna", "ben")
	state := k.line.current()
	k.lose("anna")
	k.lose("ben")
	if k.line.place().Number != state.Number {
		t.Fatal("the group ended while its members may still come back")
	}
	k.enter("ben", &state)
	k.wantLead("ben", "it is back and holds the state")
	k.gone("ben")
	k.gone("anna")
	if k.line.live || len(k.line.names) != 0 {
		t.Error("a group without any seat goes on")
	}
}

// Rule 2: members prove their state.

func TestTheServerTellsOnlyAHashOfAState(t *testing.T) {
	k := newTalk(t, "anna", "ben")
	var all strings.Builder
	k.onStep = func(_, _, _ string, _ any, out []Out) { all.WriteString(asJSON(t, out)) }
	k.taken("anna", Commit{Next: proof("founded")})
	k.taken("anna", k.letIn("ben"))
	k.enter("cleo", nil)
	k.lose("ben")
	k.taken("anna", k.letIn("cleo"))
	for _, p := range []Proof{proof("founded"), proof("state 2"), proof("state 3")} {
		if secret := strings.Trim(asJSON(t, p), `"`); strings.Contains(all.String(), secret) {
			t.Errorf("the server told the proof %s", secret)
		}
	}
	name := strings.Trim(asJSON(t, k.line.current().Name()), `"`)
	if !strings.Contains(all.String(), name) {
		t.Error("the server never told the name of the state")
	}
}

func TestTheNameOfAStateDoesNotProveIt(t *testing.T) {
	k := grouped(t, "anna")
	r := k.enter("ben", nil)[0].Message.(Room)
	guess := Claim{Run: r.Run, Number: r.Number, Proof: Proof(*r.Name)}
	k.send("ben", KindProof, Prove{State: guess})
	if k.line.seatOf(user("ben")).onLine() {
		t.Error("a newcomer is on the line with what everybody is told")
	}
	k.enter("ben", &guess)
	if k.line.seatOf(user("ben")).onLine() {
		t.Error("a newcomer enters the line with what everybody is told")
	}
	c := k.from()
	c.Base = &guess
	k.refused("anna", c, NotCurrent)
}

func TestWhoWasLetInIsOnTheLineAndProvesItsStateItself(t *testing.T) {
	k := grouped(t, "anna")
	k.enter("ben", nil)
	k.taken("anna", k.letIn("ben"))
	ben := k.line.seatOf(user("ben"))
	if ben.standing != named || ben.pkg != nil {
		t.Fatalf("after its welcome was sent: standing %d, package %q", ben.standing, ben.pkg)
	}
	k.prove("ben")
	if ben.standing != proven {
		t.Error("the proof was not noted")
	}
	k.now = k.now.Add(RenewEvery)
	k.taken("anna", k.from())
	if ben.standing != named || k.line.seatOf(user("anna")).standing != proven {
		t.Error("each state is to be proved anew, but for the one who made it")
	}
}

func TestAProofThatACommitOvertookCountsForNothing(t *testing.T) {
	k := grouped(t, "anna")
	k.enter("ben", nil)
	k.enter("cleo", nil)
	k.taken("anna", k.letIn("ben"))
	old := k.line.current()
	k.taken("anna", k.letIn("cleo"))
	if out := k.send("ben", KindProof, Prove{State: old}); len(out) != 0 || k.line.seatOf(user("ben")).standing != named {
		t.Errorf("a proof of a state that was left had an effect: %s", asJSON(t, out))
	}
}

func TestAPageThatLearnsOfItsCommitOnlyAfterItCameBackProvesIt(t *testing.T) {
	k := grouped(t, "anna", "ben")
	before := k.line.current()
	k.taken("anna", k.from())
	k.lose("anna")
	k.enter("anna", &before)
	if len(k.line.seatOf(user("anna")).pkg) == 0 {
		t.Fatal("it does not wait")
	}
	k.prove("anna")
	for _, page := range []string{"anna", "ben"} {
		if m := k.told(page, KindSeat); len(m) != 1 || m[0].(Seat).Package != nil {
			t.Errorf("%s is not told that anna waits no more: %s", page, asJSON(t, k.out))
		}
	}
	k.refused("anna", k.letIn("anna"), Malformed)
	if s := k.line.seatOf(user("anna")); s.standing != proven || s.pkg != nil {
		t.Error("it is not on the line")
	}
}

// Rule 11: no group survives a restart of the server.

func TestNoStateFromBeforeARestartCounts(t *testing.T) {
	k := grouped(t, "anna", "ben")
	before := k.line.current()
	k.line = New(Run([]byte("run after restart")[:16]))
	k.enter("ben", &before)
	k.enter("anna", &before)
	if k.line.live {
		t.Fatal("the group survived")
	}
	k.wantLead("ben", "the first one back founds")
	for range before.Number {
		k.now = k.now.Add(RenewEvery)
		c := k.from()
		if !k.line.live {
			c = Commit{}
		}
		c.Next = before.Proof // the same proof under the same number
		k.taken("ben", c)
	}
	k.enter("anna", &before)
	if k.line.number != before.Number || k.line.seatOf(user("anna")).onLine() {
		t.Error("a state from before the restart is taken for the current one")
	}
}

// Rule 3: the lead, and the queue behind it.

func TestTheLeadIsWhoIsSeatedLongestAndOnTheLine(t *testing.T) {
	k := newTalk(t, "anna", "ben", "cleo")
	k.wantLead("anna", "without a group it is the first")
	k.taken("anna", Commit{Next: proof("founded")})
	k.taken("anna", k.letIn("cleo"))
	k.gone("anna")
	k.wantLead("cleo", "ben is seated longer but waits to be let in")
	if m := k.told("ben", KindSeat); len(m) != 1 || *m[0].(Seat).Lead != user("cleo") {
		t.Errorf("ben was not told who leads: %s", asJSON(t, k.out))
	}
}

func TestWhoIsAloneIsToldNothingOfItsOwn(t *testing.T) {
	k := grouped(t, "anna")
	if out := append(k.send("anna", KindBeat, Beat{Heartbeat: []byte("signed")}), k.send("anna", KindPropose, Propose{Number: 1, Proposal: []byte("x")})...); len(out) != 0 {
		t.Errorf("messages for nobody: %s", asJSON(t, out))
	}
}

func TestTheLeadPassesOnWhenItsPageGivesNoSign(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	if out := k.wait(SeenFor, "ben", "cleo"); len(out) != 0 {
		t.Errorf("after %v: %s", SeenFor, asJSON(t, out))
	}
	k.wait(time.Second, "ben", "cleo")
	k.wantLead("ben", "anna gave no sign for more than 6 seconds")
	for _, page := range []string{"anna", "ben", "cleo"} {
		if len(k.told(page, KindLead)) != 1 {
			t.Errorf("%s was not told", page)
		}
	}
	if out := k.wait(10*time.Second, "anna", "ben", "cleo"); len(out) != 0 {
		t.Errorf("anna is awake again and something changed: %s", asJSON(t, out))
	}
	k.wantLead("ben", "who wakes up does not take the lead back")
}

func TestAnyMessageCountsAsASignOfLife(t *testing.T) {
	k := grouped(t, "anna", "ben")
	for range 5 {
		k.wait(4*time.Second, "ben")
		k.send("anna", KindBeat, Beat{Heartbeat: []byte("signed")})
	}
	k.wantLead("anna", "it sends")
}

func TestNobodyLeadsWhileNobodyGivesASign(t *testing.T) {
	k := grouped(t, "anna", "ben")
	k.wait(time.Minute)
	k.wantLead("", "all are silent")
	if !k.line.live {
		t.Error("the group is gone")
	}
	k.line.Seen(k.now, k.conns["ben"])
	k.wait(500*time.Millisecond, "ben")
	k.wantLead("ben", "it is the first to give a sign again")
}

func TestAHeldSeatKeepsItsPlaceButDoesNotLead(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	state := k.line.current()
	k.lose("anna")
	k.wantLead("ben", "anna has no connection")
	if m := k.told("cleo", KindSeat); len(m) != 1 || m[0].(Seat).Status != SeatHeld {
		t.Errorf("cleo was told %s", asJSON(t, k.out))
	}
	k.enter("anna", &state)
	k.wantLead("ben", "the lead stays where it is")
	k.gone("ben")
	k.wantLead("anna", "it kept its place before cleo")
}

func TestAReloadedPageGoesToTheEndOfTheQueue(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	k.enter("anna", nil)
	k.wantLead("ben", "the new page of anna holds nothing")
	k.taken("ben", withRemoves(k.letIn("anna"), "anna"))
	k.gone("ben")
	k.wantLead("cleo", "anna came after it")
}

func TestWhoLeavesItsOwnGroupDoesNotKeepTheLead(t *testing.T) {
	// Founding and leaving in one breath, again and again, would keep everybody else out for good.
	k := newTalk(t, "mallory", "ben")
	for i := range 200 {
		k.now = k.now.Add(4 * time.Second)
		k.line.Seen(k.now, k.conns["mallory"])
		k.line.Seen(k.now, k.conns["ben"])
		if k.leads() != "mallory" {
			return // ben can found one
		}
		k.taken("mallory", Commit{Next: proof(fmt.Sprint("round ", i))})
		k.send("mallory", KindOffer, Offer{Package: pack("mallory")})
	}
	t.Errorf("after 200 rounds, 800 s: %s leads, number %d, ben still waits", k.leads(), k.line.number)
}

func TestWhoHadLeftTheLineGoesToTheEndOfTheQueueToo(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	state := k.line.current()
	k.send("anna", KindOffer, Offer{Package: grouplinetest.KeyPackage("another")})
	k.enter("anna", &state)
	k.gone("ben")
	k.wantLead("cleo", "anna gave its place away when it asked to be let in")
}

func TestAnEarlierConnectionOfAMemberCountsNoLonger(t *testing.T) {
	k := grouped(t, "anna", "ben")
	old := k.conns["anna"]
	k.enter("anna", nil)
	k.conns["anna"], k.last = old, k.last+1
	if out := k.send("anna", KindCommit, k.from()); out != nil {
		t.Errorf("the earlier page still commits: %s", asJSON(t, out))
	}
	if out := k.lose("anna"); out != nil || k.line.seatOf(user("anna")).conn == 0 {
		t.Error("the end of the earlier connection ended the new one")
	}
}

func TestOnlyTheLeadCommits(t *testing.T) {
	k := grouped(t, "anna", "ben")
	k.enter("cleo", nil)
	k.refused("ben", k.letIn("cleo"), NotLead)
	k.taken("anna", k.letIn("cleo"))
}

func TestOnlyTheLeadFoundsAGroup(t *testing.T) {
	k := newTalk(t, "anna", "ben")
	k.refused("ben", Commit{Next: proof("mine")}, NotLead)
	k.taken("anna", Commit{Next: proof("founded")})
	k.refused("anna", Commit{Next: proof("another")}, NotCurrent)
}

func TestOthersProposeTheRenewalOfTheirKey(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	p := Propose{Number: k.line.number, Proposal: []byte("update")}
	k.send("ben", KindPropose, p)
	if len(k.told("anna", KindProposal)) != 1 || len(k.told("cleo", KindProposal)) != 1 || len(k.told("ben", KindProposal)) != 0 {
		t.Errorf("the proposal went to %s", asJSON(t, k.out))
	}
	r := k.enter("dora", nil)[0].Message.(Room)
	if string(r.Seats[1].Proposal) != "update" {
		t.Error("who comes later does not hear of the proposal")
	}
	c := k.from()
	c.Renews = users("ben")
	k.taken("anna", c)
	if k.line.names[user("ben")].proposal != nil {
		t.Error("a proposal outlived the state it was made for")
	}
	if out := k.send("ben", KindPropose, p); out != nil {
		t.Error("a proposal for a state that was left was passed on")
	}
	if out := k.send("dora", KindPropose, Propose{Number: k.line.number, Proposal: []byte("x")}); out != nil {
		t.Error("a proposal of somebody who is not on the line was passed on")
	}
}

// A commit on its way may use the first proposal of a member. Whoever had another
// one, or none, could not follow it and would complain about an honest lead.
func TestOnlyTheFirstProposalOfAMemberInAStateCounts(t *testing.T) {
	for name, happens := range map[string]func(k *talk, state Claim){
		"proposes again":            func(*talk, Claim) {},
		"drops":                     func(k *talk, state Claim) { k.away("cleo", 3*time.Second, state) },
		"opens a second tab":        func(k *talk, state Claim) { k.enter("cleo", &state) },
		"leaves and comes back":     func(k *talk, state Claim) { k.gone("cleo"); k.enter("cleo", &state) },
		"asks to be let in, proves": func(k *talk, _ Claim) { k.send("cleo", KindOffer, Offer{Package: pack("cleo")}); k.prove("cleo") },
	} {
		t.Run(name, func(t *testing.T) {
			k := grouped(t, "anna", "ben", "cleo")
			state := k.line.current()
			first, second := Propose{Number: state.Number, Proposal: []byte("first")}, Propose{Number: state.Number, Proposal: []byte("second")}
			k.send("cleo", KindPropose, first)
			happens(k, state)
			if out := k.send("cleo", KindPropose, second); out != nil {
				t.Errorf("the second one was passed on: %s", asJSON(t, out))
			}
			k.enter("ben", &state)
			for _, s := range k.told("ben", KindRoom)[0].(Room).Seats {
				if s.User == user("cleo") && string(s.Proposal) != "first" {
					t.Errorf("who comes back is shown %q", s.Proposal)
				}
			}
			k.taken("anna", k.renews("cleo"))
			k.proveAll()
			k.wait(RenewEvery, "anna", "ben", "cleo")
			if k.proposes("cleo"); k.out == nil {
				t.Error("cleo cannot propose in the next state")
			}
		})
	}
}

func TestTheProposalOfWhoLeftIsToldToWhoComesBack(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	state := k.line.current()
	k.send("cleo", KindPropose, Propose{Number: state.Number, Proposal: []byte("first")})
	k.gone("cleo")
	k.enter("ben", &state)
	told := k.told("ben", KindProposal)
	if len(told) != 1 || string(told[0].(Proposal).Proposal) != "first" || k.told("anna", KindProposal) != nil {
		t.Fatalf("ben was told %s", asJSON(t, k.out))
	}
	k.taken("anna", k.renews("cleo")) // the lead made it before it heard that cleo has left
	if !k.line.renewedLately(k.now, user("cleo")) {
		t.Error("the renewal does not count")
	}
}

func TestAKeyIsRenewedAtMostOnceAMinute(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	k.proposes("ben")
	k.taken("anna", k.renews("ben"))
	k.now = k.now.Add(RenewEvery - time.Second)
	if k.proposes("ben"); len(k.out) != 0 {
		t.Errorf("a second renewal within a minute: %s", asJSON(t, k.out))
	}
	if k.proposes("cleo"); len(k.told("anna", KindProposal)) != 1 {
		t.Error("cleo has to wait because of ben")
	}
	state := k.line.current()
	k.enter("ben", &state)
	if k.proposes("ben"); len(k.out) != 0 {
		t.Error("a new connection is a way around it")
	}
	k.gone("ben")
	k.enter("ben", &state)
	if k.proposes("ben"); len(k.out) != 0 {
		t.Error("leaving and coming back in one breath is a way around it")
	}
	k.now = k.now.Add(time.Second)
	if k.proposes("ben"); len(k.told("anna", KindProposal)) != 1 {
		t.Error("ben cannot ask again after a minute")
	}
}

func TestRenewalsAreForgottenAfterAMinute(t *testing.T) {
	k := grouped(t, "anna", "ben")
	k.proposes("ben")
	k.taken("anna", k.renews("ben"))
	k.taken("anna", k.from())
	if k.wait(RenewEvery-time.Second, "anna", "ben"); len(k.line.renewed) != 2 {
		t.Errorf("%d members are remembered, want 2", len(k.line.renewed))
	}
	if k.wait(time.Second, "anna", "ben"); len(k.line.renewed) != 0 {
		t.Errorf("%d members are remembered for good", len(k.line.renewed))
	}
}

func TestNamingSomebodyWhoDidNotProposeDoesNotCountAsTheirRenewal(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	k.taken("anna", k.renews("ben"))
	if k.proposes("ben"); len(k.told("anna", KindProposal)) != 1 {
		t.Error("ben's key was not renewed, and it has to wait all the same")
	}
}

func TestWhoOffersAPackageLeavesTheLine(t *testing.T) {
	k := grouped(t, "anna", "ben")
	k.send("anna", KindOffer, Offer{Package: grouplinetest.KeyPackage("another")})
	k.wantLead("ben", "anna says that it does not hold the state")
	if m := k.told("ben", KindSeat); len(m) != 1 || !bytes.Equal(m[0].(Seat).Package, grouplinetest.KeyPackage("another")) {
		t.Errorf("ben was told %s", asJSON(t, k.out))
	}
}

func withRemoves(c Commit, members ...string) Commit {
	c.Removes = users(members...)
	return c
}
