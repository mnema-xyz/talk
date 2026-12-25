package groupline

import (
	"encoding/base64"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
)

func (k *talk) enterGuest(name, link string) []Out {
	k.last++
	k.conns[name], k.names[k.last] = k.last, name
	m := Enter{Package: pack(name), Link: user(link)}
	return k.did("enter", name, "", m, k.line.Enter(k.now, k.last, user(name), m))
}

// guested is a Talk whose members and guests are all in the group and have proved it.
func guested(t *testing.T, members []string, guests ...string) *talk {
	t.Helper()
	k := grouped(t, members...)
	for _, g := range guests {
		k.enterGuest(g, "a link")
	}
	if len(guests) > 0 {
		k.taken(members[0], k.letIn(guests...))
	}
	k.proveAll()
	return k
}

func (k *talk) leader() string {
	for _, s := range k.line.seats {
		if s == k.line.lead {
			return k.names[s.conn]
		}
	}
	return ""
}

func (k *talk) refusal(page string, c Commit) Reason {
	for _, o := range k.send(page, KindCommit, c) {
		if r, ok := o.Message.(Refused); ok {
			return r.Reason
		}
	}
	return ""
}

func TestAGuestLeadsOnlyWhileNoMemberCan(t *testing.T) {
	k := guested(t, []string{"anna", "ben"}, "gil", "gus")
	k.lose("anna")
	if got := k.leader(); got != "ben" {
		t.Fatalf("%q leads after anna, want ben", got)
	}
	k.lose("ben")
	if got := k.leader(); got != "gil" {
		t.Fatalf("%q leads without members, want the guest seated longest", got)
	}
	k.enter("cleo", nil)
	k.taken("gil", k.letIn("cleo"))
	if got := k.leader(); got != "gil" {
		t.Errorf("%q leads before cleo has shown that she holds the state", got)
	}
	if k.prove("cleo"); k.leader() != "cleo" {
		t.Errorf("%q leads, although a member can", k.leader())
	}
}

func TestAMemberFoundsBeforeAGuestWhoWasThereFirst(t *testing.T) {
	k := newTalk(t)
	k.enterGuest("gil", "a link")
	if k.leader() != "gil" {
		t.Error("a guest alone cannot found a group")
	}
	if k.enter("anna", nil); k.leader() != "anna" {
		t.Errorf("%q is to found the group", k.leader())
	}
}

func TestAGuestsTurnComesFiveSecondsAfterTheMembers(t *testing.T) {
	k := guested(t, []string{"anna", "ben"}, "gil")
	k.enter("cleo", nil)
	awake := []string{"anna", "ben", "gil", "cleo"}
	k.wait(9900*time.Millisecond, awake...)
	if why := k.refusal("gil", k.letIn("cleo")); why != NotLead {
		t.Fatalf("after 9.9 seconds: %q, want %q", why, NotLead)
	}
	k.wait(100*time.Millisecond, awake...)
	k.taken("gil", k.letIn("cleo")) // and the package still waits by then
	if k.leader() != "anna" {
		t.Errorf("%q leads after a guest stood in for anna", k.leader())
	}
}

func TestAPackageWaitsLongerOnlyWhileAGuestCouldUseIt(t *testing.T) {
	for _, guests := range [][]string{nil, {"gil"}} {
		k, want := guested(t, []string{"anna", "ben"}, guests...), VainAfter
		if len(guests) > 0 {
			want += TurnAfter
		}
		k.enter("cleo", nil)
		awake := append([]string{"anna", "ben", "cleo"}, guests...)
		k.wait(want-500*time.Millisecond, awake...)
		if k.line.seatOf(user("cleo")).pkg == nil {
			t.Errorf("%d guests: the package was dropped before %v", len(guests), want)
		}
		if k.wait(500*time.Millisecond, awake...); k.line.seatOf(user("cleo")).pkg != nil {
			t.Errorf("%d guests: the package still waits after %v", len(guests), want)
		}
	}
}

func TestAGuestLeavesEveryKindOfWorkToTheMembersFirst(t *testing.T) {
	k := guested(t, []string{"anna", "ben", "cleo"}, "gil")
	k.gone("cleo") // her key has to go
	awake := []string{"anna", "ben", "gil", "dora"}
	k.wait(9900*time.Millisecond, awake...)
	if why := k.refusal("gil", withRemoves(k.from(), "cleo")); why != NotLead {
		t.Errorf("an old key after 9.9 seconds: %q, want %q", why, NotLead)
	}
	k.enter("dora", nil)
	k.wait(6*time.Second, awake...)
	if why := k.refusal("gil", withRemoves(k.letIn("dora"), "cleo")); why != NotLead {
		t.Errorf("a package that is 6 seconds old, along with the old key: %q, want %q", why, NotLead)
	}
	k.taken("gil", withRemoves(k.from(), "cleo"))
}

func TestTheComplaintOfAGuestMovesNobodyElse(t *testing.T) {
	k := guested(t, []string{"anna", "ben"}, "gil", "gus")
	k.taken("anna", k.from())
	for _, g := range []string{"gil", "gus"} {
		k.send(g, KindComplain, Complain{Number: k.line.number})
	}
	if !k.line.live || k.leader() != "anna" || k.line.GivenUp != 0 {
		t.Errorf("live %t, %q leads, given up %d times", k.line.live, k.leader(), k.line.GivenUp)
	}
	if k.line.seatOf(user("gil")).onLine() {
		t.Error("a guest who cannot follow is still on the line")
	}
}

func waitOf(out []Out) (wait time.Duration) {
	for _, o := range out {
		if l, ok := o.Message.(Later); ok {
			wait = time.Duration(l.WaitMS) * time.Millisecond
		}
	}
	return wait
}

func TestTheGuestsOfALinkShareAllTriesButTheirFirst(t *testing.T) {
	k := newTalk(t, "anna")
	guests := []string{"g1", "g2", "g3", "g4", "g5", "g6", "g7", "g8", "g9", "g10"}
	for _, g := range guests {
		if wait := waitOf(k.enterGuest(g, "a link")); wait != 0 {
			t.Fatalf("%s has to wait %v with its first try", g, wait)
		}
	}
	for i, g := range guests[:5] {
		wait := waitOf(k.send(g, KindOffer, Offer{Package: pack(g)}))
		if (wait > 0) != (i == AskAtOnce) {
			t.Errorf("try %d of the link: wait %v", i+1, wait)
		}
	}
	if k.enterGuest("other", "another link"); waitOf(k.send("other", KindOffer, Offer{Package: pack("other")})) != 0 {
		t.Error("the guests of one link pay for those of another")
	}
	k.gone("g1")
	if waitOf(k.enterGuest("g1", "a link")) == 0 {
		t.Error("a guest has a second first try after it left and came back")
	}
}

func TestEachGuestHasAFirstTryAgainAfterAGroupWasGivenUp(t *testing.T) {
	k := guested(t, []string{"anna"}, "gil", "gus")
	k.enter("cleo", nil)
	k.wait(6500*time.Millisecond, "gil", "gus", "cleo") // anna gives no sign
	if k.line.GivenUp != 1 || k.leader() != "cleo" {
		t.Fatalf("given up %d times, %q leads", k.line.GivenUp, k.leader())
	}
	for range AskAtOnce {
		k.line.asking.pay(k.now, user("a link"))
	}
	for _, g := range []string{"gil", "gus"} {
		if wait := waitOf(k.send(g, KindOffer, Offer{Package: pack(g)})); wait != 0 {
			t.Errorf("%s has to wait %v", g, wait)
		}
	}
}

func TestAGuestWhoWaitsIsNoReasonToGiveUpTheGroupOfAMemberWhoIsThere(t *testing.T) {
	k := grouped(t, "anna")
	k.enterGuest("gil", "a link")
	k.wait(time.Minute, "anna", "gil") // and anna does nothing for him
	if k.line.GivenUp != 0 {
		t.Fatalf("given up %d times", k.line.GivenUp)
	}
	k.wait(10*time.Second, "gil")
	if k.send("gil", KindOffer, Offer{Package: pack("gil")}); k.leader() == "anna" {
		t.Error("anna leads, although she gives no sign")
	}
	k.wait(6*time.Second, "gil")
	if k.line.GivenUp != 1 {
		t.Errorf("given up %d times: nobody is there who could let gil in", k.line.GivenUp)
	}
}

func TestTheOthersSeeWhoIsAGuest(t *testing.T) {
	k := grouped(t, "anna")
	told := k.enterGuest("gil", "a link")
	if !slices.ContainsFunc(told, func(o Out) bool { s, ok := o.Message.(Seat); return ok && s.User == user("gil") && s.Guest }) {
		t.Error("nobody is told that gil is a guest")
	}
	for _, s := range k.line.room().Seats {
		if s.Guest != (s.User == user("gil")) {
			t.Errorf("%v: guest %t", s.User, s.Guest)
		}
	}
	if m, err := DecodeEnter([]byte(`{"package":"` + base64.StdEncoding.EncodeToString(pack("gil")) + `","link":"` + user("a link").String() + `","Link":"` + user("a link").String() + `"}`)); err != nil || m.Link != uuid.Nil {
		t.Errorf("a page says itself over which link it came: %v, %v", m.Link, err)
	}
}

func TestMembersWhoAreFollowingACommitOfAGuestKeepTheGroup(t *testing.T) {
	k := guested(t, []string{"anna", "ben"}, "gil")
	k.enter("cleo", nil)
	awake := []string{"anna", "ben", "gil", "cleo"}
	for range 3 {
		k.wait(10*time.Second, awake...)
		k.taken("gil", k.letIn("cleo"))
		k.send("cleo", KindComplain, Complain{Number: k.line.number})
		k.wait(500*time.Millisecond, awake...) // the answers of anna and ben are on their way
		k.prove("anna")
		k.prove("ben")
		k.send("cleo", KindOffer, Offer{Package: pack("cleo")})
	}
	if k.line.GivenUp != 0 {
		t.Error("the group was given up, although two members hold it")
	}
}
