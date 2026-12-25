package groupline

import (
	"testing"
	"time"
)

// A key that is never renewed. The pages stop sending when for 45 minutes nothing
// that a member signed proves that it is there. So a changed page whose heartbeats
// are worthless, which the server cannot tell, and that keeps its key, would
// silence everybody else.

// honestAge is how old the key of an honest page can get: it renews after half an
// hour, stops itself after 40 minutes, and the others know that.
const honestAge = 40 * time.Minute

// awake lets time pass in which all these pages are there and send heartbeats.
func (k *talk) awake(d time.Duration, pages ...string) {
	const every = 5 * time.Minute
	for ; d > 0; d -= every {
		for _, page := range pages {
			k.send(page, KindBeat, Beat{Heartbeat: []byte("beat")})
		}
		k.wait(min(d, every), pages...)
	}
}

// renew takes a commit of the lead that renews its own key and those of others, as they propose.
func (k *talk) renew(lead string, others ...string) {
	k.t.Helper()
	c := k.from()
	for _, page := range others {
		k.send(page, KindPropose, Propose{Number: k.line.number, Proposal: []byte("update of " + page)})
		c.Renews = append(c.Renews, user(page))
	}
	k.taken(lead, c)
	k.proveAll()
}

func TestAKeyThatIsNeverRenewedIsTakenOutAlthoughItsMemberIsAwake(t *testing.T) {
	members := []string{"anna", "ben", "mallory"}
	k := grouped(t, members...)
	k.awake(30*time.Minute, members...)
	k.renew("anna", "ben")
	k.awake(KeyFor-30*time.Minute-time.Second, members...)
	k.refused("anna", k.removes("mallory"), StillHere)
	k.wait(time.Second, members...)
	k.refused("ben", k.removes("mallory"), NotLead) // the lead has the first try
	k.refused("anna", k.removes("ben"), StillHere)
	k.taken("anna", k.removes("mallory"))
	if s := k.line.seatOf(user("mallory")); s.onLine() {
		t.Error("mallory goes on with the old key")
	}
	k.send("mallory", KindOffer, Offer{Package: pack("mallory")})
	k.taken("anna", k.letIn("mallory"))
	k.prove("mallory")
	k.awake(honestAge, members...)
	k.refused("anna", k.removes("mallory"), StillHere) // the new key counts anew
}

func TestALeadThatNeverRenewsItsKeyIsTakenOutByTheOthers(t *testing.T) {
	// Letting members in does not bring a new key of the one who does it.
	members := []string{"mallory", "ben", "cleo"}
	k := grouped(t, members...)
	k.awake(30*time.Minute, members...)
	k.renew("mallory", "ben", "cleo") // and mallory's own
	k.awake(KeyFor/2, members...)
	k.enter("dora", nil)
	k.taken("mallory", k.letIn("dora"))
	k.proveAll()
	k.awake(KeyFor/2, append(members, "dora")...)
	k.refused("ben", k.removes("mallory"), NotLead)
	k.wait(TurnAfter, append(members, "dora")...)
	k.taken("ben", k.removes("mallory"))
}

func TestAnHonestMemberWhoseRenewalIsHeldUpStaysIn(t *testing.T) {
	// Ben proposes the renewal of his key after half an hour. The lead does it 10 minutes later, when his page is about to stop itself.
	members := []string{"anna", "ben", "cleo"}
	k := grouped(t, members...)
	k.awake(honestAge-10*time.Minute, members...)
	for range 10 {
		k.send("ben", KindPropose, Propose{Number: k.line.number, Proposal: []byte("update of ben")})
		k.awake(time.Minute, members...)
		k.refused("anna", k.removes("ben"), StillHere)
		k.refused("cleo", k.removes("ben"), StillHere)
	}
	k.renew("anna", "ben")
	k.awake(honestAge, members...)
	k.refused("anna", k.removes("ben"), StillHere)
}

func TestARenewalNobodyAskedForDoesNotCount(t *testing.T) {
	// Else two members could keep an old key in the group: the lead says that it was renewed.
	members := []string{"eve", "ben", "mallory"}
	k := grouped(t, members...)
	k.awake(30*time.Minute, members...)
	c := k.from()
	c.Renews = users("mallory")
	k.taken("eve", c)
	k.proveAll()
	k.awake(KeyFor-30*time.Minute+TurnAfter, members...)
	k.taken("ben", k.removes("mallory"))
}

func TestARestartStartsTheAgeOfAllKeysAnew(t *testing.T) {
	members := []string{"anna", "ben"}
	k := grouped(t, members...)
	k.awake(honestAge, members...)
	k.line = New(Run([]byte("run after restart")[:16]))
	k.enter("anna", nil)
	k.enter("ben", nil)
	k.taken("anna", withAdds(Commit{Next: proof("a new group")}, "ben"))
	k.prove("ben")
	k.awake(honestAge, members...)
	k.refused("anna", k.removes("ben"), StillHere)
}

// The server cannot tell a worthless heartbeat from a good one, so it takes a
// member that sends them for awake. Nothing such a member can do
// without a new key holds off its removal once the 42 minutes are over.
func TestNothingButANewKeyHoldsOffTheRemovalOfAnOldOne(t *testing.T) {
	for name, tricks := range map[string]func(k *talk, state Claim){
		"heartbeats without end": func(k *talk, _ Claim) {
			for range 50 {
				k.send("mallory", KindBeat, Beat{Heartbeat: []byte("worth nothing")})
			}
		},
		"proposals nobody can use": func(k *talk, state Claim) {
			k.send("mallory", KindPropose, Propose{Number: state.Number, Proposal: []byte("worth nothing")})
		},
		"new connections": func(k *talk, state Claim) { k.enter("mallory", &state) },
		"short drops":     func(k *talk, state Claim) { k.away("mallory", 100*time.Millisecond, state) },
		"leaving and coming back": func(k *talk, state Claim) {
			k.gone("mallory")
			k.enter("mallory", &state)
		},
		"proving the state": func(k *talk, state Claim) { k.send("mallory", KindProof, Prove{State: state}) },
		"complaining anew": func(k *talk, state Claim) {
			k.send("mallory", KindComplain, Complain{Number: state.Number})
			k.prove("mallory")
		},
		"asking and proving": func(k *talk, _ Claim) {
			k.send("mallory", KindOffer, Offer{Package: pack("mallory")})
			k.prove("mallory")
		},
	} {
		t.Run(name, func(t *testing.T) {
			members := []string{"anna", "ben", "mallory"}
			k := grouped(t, members...)
			play := func() { tricks(k, k.line.current()) }
			for range 41 {
				k.awake(time.Minute, members...)
				play()
			}
			lead, other := "anna", "ben"
			if k.leads() == "ben" { // a complaint costs the lead
				lead, other = other, lead
			}
			k.renew(lead, other)
			k.awake(50*time.Second, members...)
			play()
			k.refused(lead, k.removes("mallory"), StillHere)
			for range 10 + int(TurnAfter/time.Second) { // the lead does nothing about it
				k.awake(time.Second, members...)
				play()
			}
			k.refused(other, k.removes(lead), StillHere)
			k.taken(other, k.removes("mallory"))
		})
	}
}
