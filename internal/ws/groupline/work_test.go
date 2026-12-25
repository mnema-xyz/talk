package groupline

import (
	"fmt"
	"testing"
	"time"
)

// Rule 4: after five seconds anybody may.

func TestAnybodyMayDoWorkThatWaitedFiveSeconds(t *testing.T) {
	for name, work := range map[string]func(*talk) func() Commit{
		"somebody waits": func(k *talk) func() Commit {
			k.enter("dora", nil)
			return func() Commit { return k.letIn("dora") }
		},
		"somebody left": func(k *talk) func() Commit {
			k.gone("cleo")
			return func() Commit { return k.removes("cleo") }
		},
		"a key is due": func(k *talk) func() Commit {
			k.send("cleo", KindPropose, Propose{Number: k.line.number, Proposal: []byte("update")})
			return func() Commit {
				c := k.from()
				c.Renews = users("cleo")
				return c
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			k := grouped(t, "anna", "ben", "cleo")
			commit := work(k)
			k.wait(TurnAfter-time.Second, "anna", "ben", "cleo")
			k.refused("ben", commit(), NotLead)
			k.wait(time.Second, "anna", "ben", "cleo")
			k.refused("ben", k.from(), NotLead) // nothing in it is overdue
			k.taken("ben", commit())
			k.wantLead("ben", "who did the work leads")
			k.gone("ben")
			if name != "somebody left" {
				k.wantLead("cleo", "anna went to the end of the queue")
			}
		})
	}
}

func TestAnybodyMayFoundAGroupAfterFiveSeconds(t *testing.T) {
	k := newTalk(t, "anna", "ben")
	k.wait(TurnAfter-time.Second, "anna", "ben")
	k.refused("ben", Commit{Next: proof("mine")}, NotLead)
	k.wait(time.Second, "anna", "ben")
	k.taken("ben", Commit{Next: proof("mine")})
	k.wantLead("ben", "it founded the group")
}

func TestAnOldPackageGivesNobodyTheTurnToFound(t *testing.T) {
	k := newTalk(t, "anna", "ben", "cleo")
	k.taken("anna", Commit{Next: proof("founded")})
	k.wait(TurnAfter, "anna", "ben", "cleo")
	k.gone("anna")
	k.wantLead("ben", "it is seated longest")
	k.refused("cleo", withAdds(Commit{Next: proof("mine")}, "ben"), NotLead)
	k.taken("ben", withAdds(Commit{Next: proof("a new group")}, "cleo"))
}

func TestAnybodyMayRemoveASilentMemberFiveSecondsAfterTheLead(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	k.wait(SilentLimit, "anna", "ben", "cleo")
	k.send("anna", KindBeat, Beat{Heartbeat: []byte("signed")})
	k.refused("ben", k.removes("cleo"), NotLead)
	k.wait(TurnAfter, "anna", "ben", "cleo")
	k.taken("ben", k.removes("cleo"))
}

func TestOtherCommitsDoNotStopTheClockOfAPieceOfWork(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	k.gone("cleo")
	k.taken("anna", k.from()) // without the work that waits
	k.wait(TurnAfter-time.Second, "anna", "ben")
	k.enter("dora", nil)
	k.taken("anna", k.letIn("dora"))
	k.wait(time.Second, "anna", "ben", "dora")
	k.taken("ben", k.removes("cleo"))
}

// Rule 5: a complaint moves the lead and nothing else.

func TestAComplaintMovesTheMakerToTheEndAndTheComplainantBehindIt(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	number := k.line.number
	k.send("ben", KindComplain, Complain{Number: number})
	k.wantLead("cleo", "anna made the commit")
	if k.line.number != number || !k.line.live {
		t.Error("the state changed")
	}
	if m := k.told("cleo", KindSeat); len(m) != 1 || *m[0].(Seat).Lead != user("cleo") {
		t.Errorf("cleo was told %s", asJSON(t, k.out))
	}
	var queue []string
	for _, s := range k.line.seats {
		queue = append(queue, k.names[s.conn])
	}
	if fmt.Sprint(queue) != "[cleo anna ben]" {
		t.Errorf("the queue is %v", queue)
	}
}

func TestAComplaintAboutAStateThatWasLeftOrByItsMakerCountsForNothing(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	left := k.line.number
	k.taken("anna", k.from())
	for page, number := range map[string]uint64{"ben": left, "anna": k.line.number, "cleo": k.line.number + 1} {
		if out := k.send(page, KindComplain, Complain{Number: number}); out != nil {
			t.Errorf("the complaint of %s about %d: %s", page, number, asJSON(t, out))
		}
	}
	k.wantLead("anna", "nobody has complained about the current state")
}

func TestAComplaintCountsOnce(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	number := k.line.number
	k.send("ben", KindComplain, Complain{Number: number})
	if out := k.send("ben", KindComplain, Complain{Number: number}); out != nil {
		t.Errorf("the second one had an effect: %s", asJSON(t, out))
	}
}

// Rule 6: what waits in vain.

func TestAPackageNobodyUsesIsDroppedAfterTenSeconds(t *testing.T) {
	k := grouped(t, "anna", "ben")
	k.enter("cleo", nil)
	k.wait(VainAfter-time.Second, "anna", "ben", "cleo")
	if k.line.seatOf(user("cleo")).pkg == nil {
		t.Fatal("too early")
	}
	number := k.line.number
	k.wait(time.Second, "anna", "ben", "cleo")
	if len(k.told("cleo", KindLater)) != 1 || k.line.seatOf(user("cleo")).pkg != nil {
		t.Errorf("cleo was told %s", asJSON(t, k.out))
	}
	if !k.line.live || k.line.number != number {
		t.Error("that cost the others their group")
	}
	k.send("cleo", KindOffer, Offer{Package: pack("cleo")})
	k.wait(VainAfter-time.Second, "anna", "ben", "cleo")
	if k.line.seatOf(user("cleo")).pkg == nil {
		t.Error("a new package does not get its own ten seconds")
	}
}

func TestAGroupNoConnectedMemberHoldsIsGivenUpAtOnce(t *testing.T) {
	k := grouped(t, "anna", "ben")
	k.lose("anna")
	k.lose("ben")
	if k.wait(time.Minute); !k.line.live {
		t.Error("given up although nobody waits")
	}
	k.enter("cleo", nil)
	k.wait(500*time.Millisecond, "cleo")
	if k.line.live {
		t.Fatal("cleo waits for members without a connection")
	}
	k.wantLead("cleo", "it founds the next group")
	if p := k.told("cleo", KindLead); len(p) != 1 || p[0].(Lead).Number != 0 {
		t.Errorf("cleo was told %s", asJSON(t, k.out))
	}
}

func TestAGroupWhoseMembersGiveNoSignIsGivenUpAfterFiveSeconds(t *testing.T) {
	k := grouped(t, "anna", "ben")
	k.wait(SeenFor)
	k.enter("cleo", nil)
	if k.wait(TurnAfter-time.Second, "cleo"); !k.line.live {
		t.Fatal("too early")
	}
	k.wait(time.Second, "cleo")
	k.wantLead("cleo", "anna and ben gave no sign")
	if k.line.live {
		t.Error("the group goes on")
	}
}

func TestAGroupOnlyItsMakerHoldsIsGivenUpAfterTenSeconds(t *testing.T) {
	// The clock does not start again with each welcome that is of no use.
	k := grouped(t, "anna")
	k.enter("ben", nil)
	for i := range 3 {
		if !k.line.live {
			t.Fatal("too early")
		}
		c := k.letIn("ben")
		if i > 0 {
			c.Removes = users("ben")
		}
		k.taken("anna", c)
		k.wait(3*time.Second, "anna", "ben")
		k.send("ben", KindOffer, Offer{Package: pack("ben")})
	}
	k.wait(time.Second, "anna", "ben")
	if k.line.live {
		t.Fatal("the group goes on")
	}
	k.wantLead("ben", "anna had its turn")
}

func TestAGroupEverybodyComplainedAboutIsGivenUpAtOnce(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	k.now = k.now.Add(RenewEvery)
	k.wait(0)
	k.taken("anna", k.from())
	k.send("ben", KindComplain, Complain{Number: k.line.number})
	if !k.line.live {
		t.Fatal("cleo has not said anything yet")
	}
	k.send("cleo", KindComplain, Complain{Number: k.line.number})
	if k.line.live {
		t.Fatal("the group goes on although nobody but its maker can use it")
	}
	k.wantLead("ben", "it is the first in the queue but for the maker")
}

func TestAProofKeepsAGroupTheOthersComplainAbout(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	k.now = k.now.Add(RenewEvery)
	k.taken("anna", k.from())
	k.prove("ben")
	k.send("cleo", KindComplain, Complain{Number: k.line.number})
	if !k.line.live {
		t.Error("ben can use it")
	}
}

func TestAHeldSeatThatProvedTheStateKeepsTheGroup(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	k.lose("cleo")
	k.send("ben", KindComplain, Complain{Number: k.line.number})
	if !k.line.live {
		t.Error("cleo holds the state and may be back in a moment")
	}
}

func TestReconnectingDoesNotKeepAGroupThatLetsNobodyIn(t *testing.T) {
	k := grouped(t, "anna")
	for range 3 {
		k.enter("ben", nil)
		k.wait(3*time.Second, "anna", "ben")
	}
	k.enter("ben", nil)
	k.wait(time.Second, "anna", "ben")
	if k.line.live {
		t.Error("ben has waited for ten seconds, and only anna holds the group")
	}
}

func TestAHeldSeatThatDidNotProveTheStateKeepsNoGroup(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	k.now = k.now.Add(RenewEvery)
	k.taken("anna", k.from())
	k.lose("cleo")
	k.send("ben", KindComplain, Complain{Number: k.line.number})
	if k.line.live {
		t.Error("nobody who is here can use the group but its maker")
	}
}

func TestAProofSaidAgainDoesNotKeepAPackageWaiting(t *testing.T) {
	k := grouped(t, "anna", "ben")
	k.enter("cleo", nil)
	for range 11 {
		k.prove("ben")
		k.wait(time.Second, "anna", "ben", "cleo")
	}
	if k.line.seatOf(user("cleo")).pkg != nil {
		t.Error("the package waits for ever")
	}
}

// Rule 7: the limit on asking again.

func (k *talk) offers(page string) (kept bool, wait time.Duration) {
	k.send(page, KindOffer, Offer{Package: pack(page)})
	if m := k.told(page, KindLater); len(m) == 1 {
		wait = time.Duration(m[0].(Later).WaitMS) * time.Millisecond
	}
	return k.line.seatOf(user(page)).pkg != nil, wait
}

func TestAMemberAsksFourTimesAtOnceAndThenEveryFifteenSeconds(t *testing.T) {
	k := grouped(t, "anna")
	k.enter("ben", nil) // the first time
	for range AskAtOnce - 1 {
		if kept, _ := k.offers("ben"); !kept {
			t.Fatal("too few")
		}
	}
	if kept, wait := k.offers("ben"); kept || wait != AskEvery {
		t.Errorf("the fifth: kept %v, wait %v", kept, wait)
	}
	k.now = k.now.Add(AskEvery - time.Millisecond)
	if kept, wait := k.offers("ben"); kept || wait != time.Millisecond {
		t.Errorf("a moment too early: kept %v, wait %v", kept, wait)
	}
	k.now = k.now.Add(time.Millisecond)
	if kept, _ := k.offers("ben"); !kept {
		t.Error("after 15 seconds")
	}
}

func TestLeavingAndComingBackIsNoWayAroundTheLimit(t *testing.T) {
	k := grouped(t, "anna")
	for range AskAtOnce {
		k.enter("ben", nil)
		k.gone("ben")
		k.wait(0)
	}
	k.enter("ben", nil)
	if len(k.told("ben", KindLater)) != 1 || k.line.seatOf(user("ben")).pkg != nil {
		t.Errorf("ben was told %s", asJSON(t, k.out))
	}
	k.wantLead("anna", "ben waits")
}

func TestAComplaintGivesNoTryBack(t *testing.T) {
	// Else members who complain together could ask, and make everybody change the keys, as often as they like.
	k := grouped(t, "anna", "ben", "cleo", "dora")
	k.send("ben", KindComplain, Complain{Number: k.line.number})
	k.send("cleo", KindComplain, Complain{Number: k.line.number})
	for _, page := range []string{"ben", "cleo"} {
		if n := triesLeft(k, page); n != AskAtOnce-1 { // one for coming in
			t.Errorf("%s has %d tries, want %d", page, n, AskAtOnce-1)
		}
	}
}

func TestNobodyPaysForAGroupThatWasGivenUp(t *testing.T) {
	k := grouped(t, "anna", "ben")
	for range AskAtOnce - 1 {
		k.offers("ben")
	}
	if kept, _ := k.offers("ben"); kept {
		t.Fatal("ben can still ask")
	}
	k.lose("anna")
	k.wait(500*time.Millisecond, "ben")
	if k.line.live {
		t.Fatal("the group goes on")
	}
	if kept, _ := k.offers("ben"); !kept {
		t.Error("ben cannot ask although the group is gone")
	}
}

func TestTheLimitForgetsWhoHasAllTriesAgain(t *testing.T) {
	k := newTalk(t)
	for i := range 50 {
		page := fmt.Sprint(i)
		k.enter(page, nil)
		k.gone(page)
	}
	k.wait(AskAtOnce * AskEvery)
	if n := len(k.line.asking); n != 0 {
		t.Errorf("%d members are remembered", n)
	}
}
