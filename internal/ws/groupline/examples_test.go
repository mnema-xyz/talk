package groupline

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/ws/groupline/grouplinetest"
)

// The example files are the contract between the server and the web app
// (doc/talk-lead.md): these tests write them and check them, and
// web/src/lib/media/groupMessages.test.ts reads them. After a change:
//
//	UPDATE_GROUP_EXAMPLES=1 go test ./internal/ws/groupline
//
// messages/ has each message once, stories/ what happens in a Talk step by
// step, names.json the hashes, keys.json which keys a package may have
// (usablekey_test.go). The MLS parts are plain text.

const updateExamples = "UPDATE_GROUP_EXAMPLES"

func checkExample(t *testing.T, name string, v any) {
	t.Helper()
	var want bytes.Buffer
	enc := json.NewEncoder(&want)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("testdata", filepath.FromSlash(name))
	if os.Getenv(updateExamples) != "" {
		if err := os.WriteFile(path, want.Bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	got, err := os.ReadFile(path) //nolint:gosec // a file of this package
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want.Bytes()) {
		t.Errorf("%s is not what the code writes; %s=1 rewrites it", name, updateExamples)
	}
}

type frame struct {
	Type    string `json:"type"`
	Payload any    `json:"payload"`
}

func raw(t *testing.T, v any) json.RawMessage { return json.RawMessage(asJSON(t, v)) }

func TestExampleOfEachMessage(t *testing.T) {
	channel := user("the Talk")
	state := Claim{Run: testRun, Number: 7, Proof: proof("state 7")}
	base := Claim{Run: testRun, Number: 6, Proof: proof("state 6")}
	name, anna := state.Name(), user("anna")
	place := Place{Number: 7, Lead: &anna}
	page := map[string]any{
		KindProof:    Prove{State: state},
		KindOffer:    Offer{Package: pack("ben")},
		KindPropose:  Propose{Number: 7, Proposal: []byte("update proposal of ben")},
		KindCommit:   Commit{Base: &base, Next: state.Proof, Commit: []byte("commit"), Welcome: []byte("welcome"), Adds: []Add{add("ben")}, Removes: users("ben", "cleo"), Renews: users("dora")},
		KindComplain: Complain{Number: 7},
		KindBeat:     Beat{Heartbeat: []byte("signed heartbeat of ben")},
	}
	for kind, m := range page {
		checkExample(t, "messages/page-"+kind+".json", frame{kind, FromPage{ChannelID: channel, Body: raw(t, m)}})
	}
	checkExample(t, "messages/page-voice_join.json", frame{"voice_join", map[string]any{
		"channel_id": channel, "media": 2, "tab": "page of ben", "group": Enter{State: &state, Package: pack("ben")},
	}})
	server := []Message{
		Room{Run: testRun, Name: &name, Place: place, Seats: []SeatInfo{
			{User: anna, Status: SeatHere, Proposal: []byte("update proposal of anna")}, {User: user("ben"), Status: SeatHere, Package: pack("ben")}, {User: user("cleo"), Status: SeatHeld, Guest: true},
		}},
		Seat{User: user("ben"), Status: SeatHere, Package: pack("ben"), Place: place},
		Lead{place},
		Refused{Next: proof("mine"), Reason: NotCurrent, Place: place},
		Taken{By: anna, Base: 6, Name: name, Commit: []byte("commit"), Adds: []Add{add("ben")}, Removes: users("ben", "cleo"), Renews: users("dora"), Place: place},
		Proposal{User: user("ben"), Number: 7, Proposal: []byte("update proposal of ben")},
		Heard{User: user("ben"), Heartbeat: []byte("signed heartbeat of ben")},
		Later{WaitMS: 15_000},
	}
	for i, m := range server {
		checkExample(t, "messages/server-"+m.EventName()+".json", frame{m.EventName(), ToPage{ChannelID: channel, N: uint64(i + 1), Body: raw(t, m)}})
	}
}

func TestExampleNames(t *testing.T) {
	authenticator := sha256.Sum256([]byte("epoch authenticator"))
	// Only pages make a proof: the server must not know the authenticator.
	state := Claim{Run: testRun, Number: 7, Proof: sha256.Sum256(append([]byte("mnema-group-proof-v1"), authenticator[:]...))}
	checkExample(t, "names.json", map[string]any{
		"epoch_authenticator": authenticator[:], "state": state, "name": state.Name(),
		"package": pack("ben"), "package_id": PackageIDOf(pack("ben")),
	})
}

type storyOut struct {
	To   []string `json:"to"`
	Type string   `json:"type"`
	Body Message  `json:"body"`
}

type storyStep struct {
	AtMS int64      `json:"at_ms"`
	What string     `json:"what"`
	Page string     `json:"page,omitempty"`
	Type string     `json:"type,omitempty"`
	Body any        `json:"body,omitempty"`
	Out  []storyOut `json:"out"`
}

type story struct {
	About string               `json:"about"`
	Users map[string]uuid.UUID `json:"users"`
	Steps []storyStep          `json:"steps"`
}

// tell plays a story and checks its file.
func tell(t *testing.T, file, about string, play func(*talk)) {
	t.Helper()
	k := newTalk(t)
	start, s := k.now, story{About: about, Users: map[string]uuid.UUID{}}
	k.onStep = func(what, page, kind string, body any, out []Out) {
		step := storyStep{AtMS: k.now.Sub(start).Milliseconds(), What: what, Page: page, Type: kind, Body: body, Out: []storyOut{}}
		if page != "" {
			s.Users[page] = user(page)
		}
		for _, o := range out {
			told := storyOut{Type: o.Message.EventName(), Body: o.Message}
			for _, c := range o.To {
				told.To = append(told.To, k.names[c])
			}
			step.Out = append(step.Out, told)
		}
		s.Steps = append(s.Steps, step)
	}
	play(k)
	checkExample(t, "stories/"+file+".json", s)
}

func (k *talk) found(page string) { k.taken(page, Commit{Next: proof("state 1")}) }

func TestExampleStories(t *testing.T) {
	tell(t, "found-and-let-in", "Anna is alone and founds a group. Ben and Cleo come. One commit lets both in, and each proves the state it is in.", func(k *talk) {
		k.enter("anna", nil)
		k.found("anna")
		k.enter("ben", nil)
		k.enter("cleo", nil)
		k.taken("anna", k.letIn("ben", "cleo"))
		k.proveAll()
	})
	tell(t, "renew-reload-leave", "Ben proposes the renewal of a key, Cleo reloads, Dora leaves. One commit does all of it.", func(k *talk) {
		k.everybody()
		k.send("ben", KindPropose, Propose{Number: k.line.number, Proposal: []byte("update proposal of ben")})
		k.enter("cleo", nil)
		k.gone("dora")
		c := withRemoves(k.letIn("cleo"), "cleo", "dora")
		c.Renews = users("ben")
		k.taken("anna", c)
		k.proveAll()
	})
	tell(t, "refused", "Ben commits although Anna leads. Anna commits with a package that Cleo has replaced, and then with the new one.", func(k *talk) {
		k.everybody()
		k.enter("cleo", nil)
		c := withRemoves(k.letIn("cleo"), "cleo")
		k.refused("ben", c, NotLead)
		k.send("cleo", KindOffer, Offer{Package: grouplinetest.KeyPackage("second key package of cleo")})
		k.refused("anna", c, PackageGone)
		c.Adds[0].Package = PackageIDOf(grouplinetest.KeyPackage("second key package of cleo"))
		k.taken("anna", c)
	})
	tell(t, "the-lead-drops", "Anna's connection drops. Ben leads. Anna comes back with the state of before and goes on in it. Then Ben gives no sign for more than 6 seconds.", func(k *talk) {
		k.everybody()
		state := k.line.current()
		k.lose("anna")
		k.now = k.now.Add(2 * time.Second)
		k.line.Seen(k.now, k.conns["ben"])
		k.enter("anna", &state)
		k.wait(8*time.Second, "anna", "cleo", "dora")
	})
	tell(t, "the-lead-is-late", "Erik comes, and Anna leads but does nothing. After five seconds Ben lets Erik in and leads from then on.", func(k *talk) {
		k.everybody()
		k.enter("erik", nil)
		k.wait(TurnAfter+200*time.Millisecond, "anna", "ben", "cleo", "dora", "erik")
		k.taken("ben", k.letIn("erik"))
		k.prove("erik")
	})
	tell(t, "cannot-follow", "Dora cannot follow a commit of Anna and says so. Ben leads and lets Dora in again.", func(k *talk) {
		k.everybody()
		k.gone("cleo")
		k.taken("anna", k.removes("cleo"))
		k.prove("ben")
		k.send("dora", KindComplain, Complain{Number: k.line.number})
		k.send("dora", KindOffer, Offer{Package: pack("dora")})
		k.taken("ben", withRemoves(k.letIn("dora"), "dora"))
		k.prove("dora")
	})
	tell(t, "given-up", "Nobody can follow a commit of Anna. The group ends, and Ben founds the next one.", func(k *talk) {
		k.everybody()
		k.gone("cleo")
		k.taken("anna", k.removes("cleo"))
		k.send("ben", KindComplain, Complain{Number: k.line.number})
		k.send("dora", KindComplain, Complain{Number: k.line.number})
		k.send("anna", KindOffer, Offer{Package: pack("anna")})
		k.taken("ben", withAdds(Commit{Next: proof("a new group")}, "anna"))
		k.prove("anna")
	})
	tell(t, "away-too-long", "Ben's connection drops twice, for 10 and for 8 seconds. After the second time Ben says that it holds the current state, and it does. It has to take a new key all the same, so its package waits and Anna lets it in anew.", func(k *talk) {
		k.everybody()
		state := k.line.current()
		for _, d := range []time.Duration{10 * time.Second, 8 * time.Second} {
			k.lose("ben")
			k.wait(d, "anna", "cleo", "dora")
			k.enter("ben", &state)
		}
		k.taken("anna", withRemoves(k.letIn("ben"), "ben"))
		k.prove("ben")
	})
	tell(t, "the-proposal-that-counts", "Cleo proposes the renewal of a key twice, and only the first one counts. Then Cleo leaves. Ben, who was away, comes back with the state and is told the proposal all the same. The commit of Anna that uses it was on its way, and everybody can follow it.", func(k *talk) {
		k.everybody()
		state := k.line.current()
		k.lose("ben")
		k.now = k.now.Add(time.Second)
		k.send("cleo", KindPropose, Propose{Number: state.Number, Proposal: []byte("first update proposal of cleo")})
		k.send("cleo", KindPropose, Propose{Number: state.Number, Proposal: []byte("second update proposal of cleo")})
		k.gone("cleo")
		k.enter("ben", &state)
		c := k.from()
		c.Renews = users("cleo")
		k.taken("anna", c)
		k.prove("ben")
		k.prove("dora")
	})
	tell(t, "asked-too-often", "Ben asks five times at once. The fifth package is not kept. Anna leaves, and Ben founds a group.", func(k *talk) {
		k.enter("anna", nil)
		k.found("anna")
		k.enter("ben", nil)
		for range AskAtOnce {
			k.send("ben", KindOffer, Offer{Package: pack("ben")})
		}
		k.gone("anna")
		k.found("ben")
	})
}

// everybody is the beginning of a story in which four are in the group.
func (k *talk) everybody() {
	k.enter("anna", nil)
	k.found("anna")
	for _, m := range []string{"ben", "cleo", "dora"} {
		k.enter(m, nil)
	}
	k.taken("anna", k.letIn("ben", "cleo", "dora"))
	k.proveAll()
}
