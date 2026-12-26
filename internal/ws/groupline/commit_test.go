package groupline

import (
	"bytes"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/ws/groupline/grouplinetest"
)

func TestACommitAndItsWelcomeGoWhereTheyAreNeeded(t *testing.T) {
	k := grouped(t, "anna", "ben")
	k.enter("cleo", nil)
	k.enter("dora", nil)
	k.taken("anna", k.letIn("cleo"))
	for page, want := range map[string][2]string{"anna": {"", ""}, "ben": {"commit", ""}, "cleo": {"", "welcome"}, "dora": {"commit", ""}} {
		got := k.told(page, KindCommit)[0].(Taken)
		if string(got.Commit) != want[0] || string(got.Welcome) != want[1] || len(got.Adds) != 1 {
			t.Errorf("%s got the commit %q and the welcome %q", page, got.Commit, got.Welcome)
		}
	}
}

func TestACommitWithAPackageThatWasReplacedIsRefused(t *testing.T) {
	k := grouped(t, "anna")
	k.enter("ben", nil)
	k.enter("cleo", nil)
	c := k.letIn("ben", "cleo")
	k.send("ben", KindOffer, Offer{Package: grouplinetest.KeyPackage("a newer one")})
	k.refused("anna", c, PackageGone)
	k.lose("cleo")
	k.refused("anna", k.letIn("cleo"), PackageGone)
	k.gone("cleo")
	k.refused("anna", k.letIn("cleo"), PackageGone)
}

func TestAPackageIsGoodForOneCommit(t *testing.T) {
	k := grouped(t, "anna")
	k.enter("ben", nil)
	k.taken("anna", k.letIn("ben"))
	k.refused("anna", withRemoves(k.letIn("ben"), "ben"), PackageGone)
}

func TestAMemberThatIsHereCannotBeRemoved(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	k.refused("anna", k.removes("ben"), StillHere)
	k.lose("ben")
	k.refused("anna", k.removes("ben"), StillHere)
	k.gone("ben")
	k.taken("anna", k.removes("ben"))
}

func TestWhoHeldTheStateBeforeAReloadIsRemovedAsItIsLetInAgain(t *testing.T) {
	k := grouped(t, "anna", "ben")
	k.enter("ben", nil)
	k.taken("anna", withRemoves(k.letIn("ben"), "ben"))
	if s := k.line.seatOf(user("ben")); s.standing != named {
		t.Error("ben is not on the line")
	}
	if _, in := k.line.names[user("ben")]; !in {
		t.Error("the line takes ben for removed")
	}
}

func TestASilentMemberCanBeRemoved(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	k.wait(SilentFor-time.Second, "anna", "ben", "cleo")
	k.send("cleo", KindBeat, Beat{Heartbeat: []byte("signed")})
	if len(k.told("ben", KindBeat)) != 1 || len(k.told("cleo", KindBeat)) != 0 {
		t.Errorf("the heartbeat went to %s", asJSON(t, k.out))
	}
	k.refused("anna", k.removes("ben"), StillHere)
	k.wait(time.Second, "anna", "ben", "cleo")
	k.refused("anna", k.removes("ben", "cleo"), StillHere)
	k.taken("anna", k.removes("ben"))
	if k.line.seatOf(user("ben")).onLine() {
		t.Error("who was removed is still on the line")
	}
}

func TestWhoWasJustLetInIsNotSilent(t *testing.T) {
	k := grouped(t, "anna", "cleo")
	k.enter("ben", nil)
	for range 20 { // ben asks and asks, and sends no heartbeat, for it has no state to sign one in
		k.wait(time.Minute, "anna", "ben", "cleo")
		k.offers("ben")
	}
	k.taken("anna", k.letIn("ben"))
	k.prove("ben")
	k.refused("anna", k.removes("ben"), StillHere)
}

func TestAReconnectDoesNotMakeASilentMemberHeard(t *testing.T) {
	k := grouped(t, "anna", "ben")
	k.wait(SilentFor, "anna", "ben")
	state := k.line.current()
	k.enter("ben", &state)
	k.taken("anna", k.removes("ben"))
}

func TestTheLeadCommitsWithoutWorkOnlyOnceAMinute(t *testing.T) {
	k := grouped(t, "anna", "ben")
	k.taken("anna", k.from())
	k.now = k.now.Add(RenewEvery - time.Second)
	k.refused("anna", k.from(), NothingToDo)
	c := k.from()
	c.Renews = users("ben")
	k.refused("anna", c, NothingToDo) // ben did not ask for it
	state := k.line.current()
	k.enter("anna", &state)
	k.refused("anna", k.from(), NothingToDo) // a new connection does not change that
	k.enter("cleo", nil)
	k.taken("anna", k.letIn("cleo"))
	k.now = k.now.Add(time.Second)
	k.taken("anna", k.from())
}

func TestNamesThatAreNoWorkDoNotGetAroundThat(t *testing.T) {
	for name, idle := range map[string]func(*Commit){
		"removes somebody unknown": func(c *Commit) { c.Removes = users("somebody") },
		"renews without a request": func(c *Commit) { c.Renews = users("ben") },
	} {
		t.Run(name, func(t *testing.T) {
			k := grouped(t, "anna", "ben")
			c := k.from()
			idle(&c)
			k.taken("anna", c)
			c = k.from()
			idle(&c)
			k.refused("anna", c, NothingToDo)
		})
	}
}

func TestWhoWasRemovedIsNoWorkASecondTime(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	k.gone("cleo")
	k.taken("anna", k.removes("cleo"))
	k.taken("anna", k.removes("cleo")) // counts as the one without work
	k.refused("anna", k.removes("cleo"), NothingToDo)
}

func TestEachPieceOfWorkIsReasonEnough(t *testing.T) {
	for name, work := range map[string]func(*talk) Commit{
		"lets somebody in": func(k *talk) Commit {
			k.enter("dora", nil)
			return k.letIn("dora")
		},
		"removes who left": func(k *talk) Commit {
			k.gone("ben")
			return k.removes("ben")
		},
		"renews a key": func(k *talk) Commit {
			k.send("ben", KindPropose, Propose{Number: k.line.number, Proposal: []byte("update")})
			c := k.from()
			c.Renews = users("ben")
			return c
		},
	} {
		t.Run(name, func(t *testing.T) {
			k := grouped(t, "anna", "ben")
			k.taken("anna", k.from())
			k.taken("anna", work(k))
		})
	}
}

func TestNamesTheLineDoesNotExpectAreTakenAlong(t *testing.T) {
	// The members compare the names with the content. If the line insisted on its own list, a commit whose names were
	// wrong once could keep an honest lead from working for good.
	k := grouped(t, "anna", "ben")
	k.enter("cleo", nil)
	k.taken("anna", withRemoves(k.letIn("cleo"), "cleo", "somebody"))
	if _, in := k.line.names[user("cleo")]; !in || len(k.line.names) != 3 {
		t.Errorf("the line counts %d members", len(k.line.names))
	}
}

func TestACommitThatContradictsItselfIsRefused(t *testing.T) {
	for name, spoil := range map[string]func(*Commit){
		"no commit":                     func(c *Commit) { c.Commit = nil },
		"no welcome":                    func(c *Commit) { c.Welcome = nil },
		"a welcome for nobody":          func(c *Commit) { c.Adds = nil },
		"somebody let in twice":         func(c *Commit) { c.Adds = append(c.Adds, add("cleo")) },
		"lets its sender in":            func(c *Commit) { c.Adds = append(c.Adds, add("anna")) },
		"removes its sender":            func(c *Commit) { c.Removes = users("anna") },
		"renews its sender by proposal": func(c *Commit) { c.Renews = users("anna") },
		"removes somebody twice":        func(c *Commit) { c.Removes = users("ben", "ben") },
		"renews whom it removes":        func(c *Commit) { c.Removes, c.Renews = users("ben"), users("ben") },
		"renews whom it lets in":        func(c *Commit) { c.Renews = users("cleo") },
		"lets too many in": func(c *Commit) {
			for i := range MaxAdds {
				c.Adds = append(c.Adds, add(fmt.Sprint(i)))
			}
		},
		"founds with a commit":   func(c *Commit) { c.Base = nil },
		"founds and removes":     func(c *Commit) { c.Base, c.Commit, c.Removes = nil, nil, users("ben") },
		"founds and renews keys": func(c *Commit) { c.Base, c.Commit, c.Renews = nil, nil, users("ben") },
	} {
		t.Run(name, func(t *testing.T) {
			k := grouped(t, "anna", "ben")
			k.enter("cleo", nil)
			c := k.letIn("cleo")
			spoil(&c)
			k.refused("anna", c, Malformed)
		})
	}
}

func TestAStateWithoutAProofIsRefused(t *testing.T) {
	for _, body := range []string{`{}`, `{"next":null}`, `{"NEXT":null,"x":1}`} {
		k := newTalk(t, "anna")
		out, err := k.line.Receive(k.now, k.conns["anna"], KindCommit, []byte(body))
		if err != nil || refusal(out) != Malformed || k.line.live {
			t.Errorf("%s: %s, %v", body, asJSON(t, out), err)
		}
	}
}

func TestACommitNamesAtMostAWholeTalk(t *testing.T) {
	k := grouped(t, "anna", "ben")
	c := k.from()
	for i := range MaxNames {
		c.Removes = append(c.Removes, user(fmt.Sprint("nobody ", i)))
	}
	c.Renews = users("ben")
	k.refused("anna", c, Malformed)
	c.Renews = nil
	k.taken("anna", c)
}

func TestARefusalIsSmallHoweverManyWait(t *testing.T) {
	k := grouped(t, "anna")
	for i := range 149 {
		k.last++
		k.line.Enter(k.now, k.last, user(fmt.Sprint(i)), Enter{Package: make([]byte, MaxPackage)})
	}
	out, err := k.line.Receive(k.now, k.conns["anna"], KindCommit, []byte("{}"))
	if size := len(asJSON(t, out[0].Message)); err != nil || len(out) != 1 || size > 200 {
		t.Errorf("%d messages, the first of %d bytes, %v", len(out), size, err)
	}
}

// packOf is a package of that many bytes.
func packOf(size int) []byte { return append(pack("ben"), make([]byte, size-len(pack("ben")))...) }

func TestAPackageOfEveryHonestPageIsTaken(t *testing.T) {
	const largest = 479 // of a page, with all the filler values ts-mls may put into its leaf
	for _, size := range []int{largest, MaxPackage} {
		k := grouped(t, "anna")
		k.enter("ben", nil)
		k.send("ben", KindOffer, Offer{Package: packOf(size)})
		if got := len(k.line.seatOf(user("ben")).pkg); got != size {
			t.Errorf("a package of %d bytes was not taken", size)
		}
		if _, err := DecodeEnter([]byte(asJSON(t, Enter{Package: packOf(size)}))); err != nil {
			t.Errorf("a page with a package of %d bytes cannot come in: %v", size, err)
		}
	}
}

func TestACommitThatIsTooLargeIsRefusedByName(t *testing.T) {
	k := grouped(t, "anna")
	k.enter("ben", nil)
	c := k.letIn("ben")
	c.Commit = make([]byte, MaxCommit+1)
	k.refused("anna", c, TooLarge)
	c.Commit, c.Welcome = make([]byte, MaxCommit), make([]byte, MaxWelcome+1)
	k.refused("anna", c, TooLarge)
	c.Welcome = make([]byte, MaxWelcome)
	k.taken("anna", c)
}

func TestTheLargestCommitFitsIntoAFrame(t *testing.T) {
	const frame = 128 << 10
	base := Claim{Number: 1 << 50}
	c := Commit{Base: &base, Commit: make([]byte, MaxCommit), Welcome: make([]byte, MaxWelcome)}
	for i := range MaxNames {
		c.Removes = append(c.Removes, user(fmt.Sprint(i)))
	}
	for i := range MaxAdds {
		c.Adds = append(c.Adds, add(fmt.Sprint(i)))
	}
	body, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	payload, err := json.Marshal(FromPage{Body: body})
	if err != nil {
		t.Fatal(err)
	}
	if size := len(payload) + len(`{"type":"media_commit","payload":}`); size > frame {
		t.Errorf("%d bytes, a frame has %d", size, frame)
	}
}

func TestMessagesNoHonestPageSendsAreRefused(t *testing.T) {
	k := grouped(t, "anna")
	big := func(n int) []byte { return bytes.Repeat([]byte{1}, n+1) }
	for name, m := range map[string]struct {
		kind string
		body string
	}{
		"unknown kind":          {"media_other", "{}"},
		"a kind of the server":  {KindRoom, "{}"},
		"no body":               {KindProof, ""},
		"null":                  {KindCommit, "null"},
		"not JSON":              {KindProof, "{"},
		"a proof of 31 bytes":   {KindProof, `{"state":{"run":"cnVuIG9mIHRoZSB0ZXN0cw==","number":1,"proof":"` + "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==" + `"}}`},
		"a proof not in base64": {KindProof, `{"state":{"proof":"!"}}`},
		"no package":            {KindOffer, "{}"},
		"a package too large":   {KindOffer, asJSON(t, Offer{Package: packOf(MaxPackage + 1)})},
		"no proposal":           {KindPropose, "{}"},
		"a proposal too large":  {KindPropose, asJSON(t, Propose{Proposal: big(MaxProposal)})},
		"an empty heartbeat":    {KindBeat, "{}"},
		"a heartbeat too large": {KindBeat, asJSON(t, Beat{Heartbeat: big(MaxHeartbeat)})},
	} {
		if out, err := k.line.Receive(k.now, k.conns["anna"], m.kind, []byte(m.body)); err != ErrInvalid || out != nil {
			t.Errorf("%s: %v, %v", name, out, err)
		}
	}
	if _, err := DecodeEnter([]byte(asJSON(t, Enter{Package: packOf(MaxPackage + 1)}))); err != ErrInvalid {
		t.Errorf("entering with a package too large: %v", err)
	}
	if _, err := DecodeEnter([]byte(`{"state":null}`)); err != ErrInvalid {
		t.Errorf("entering without a package: %v", err)
	}
	if m, err := DecodeEnter([]byte(asJSON(t, Enter{Package: pack("ben")}))); err != nil || m.State != nil {
		t.Errorf("entering with a package: %+v, %v", m, err)
	}
}

func TestWhoHasNoSeatChangesNothing(t *testing.T) {
	k := grouped(t, "anna")
	k.gone("ben")
	k.conns["ben"] = 99
	k.line.Seen(k.now, 99)
	if out := append(k.lose("ben"), k.send("ben", KindOffer, Offer{Package: pack("ben")})...); out != nil {
		t.Errorf("got %s", asJSON(t, out))
	}
}

// Whoever fills a package up must not keep the others who wait out of the same commit.
func TestTheLargestPackagesFitIntoOneCommit(t *testing.T) {
	const around = 8                                                 // bytes of the proposal that adds each
	if all := MaxAdds * (MaxPackage + around); all > MaxCommit*2/3 { // the rest is for the new keys
		t.Errorf("%d packages take %d bytes of the %d of a commit", MaxAdds, all, MaxCommit)
	}
}
