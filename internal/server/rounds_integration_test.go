//go:build integration

package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/round"
)

// "Who's in?" over the routes, with messages.rounds on. What is stored and
// counted is tested in internal/round.
type roundFixture struct {
	a                 *app
	owner, alice, bob *client
	ch                uuid.UUID
}

func newRoundFixture(t *testing.T, withHub bool) roundFixture {
	t.Helper()
	t.Cleanup(core.SetRoundsForTests(true))
	a := newApp(t, withHub)
	owner := a.seedAdmin()
	return roundFixture{a: a, owner: owner, alice: a.register(owner, "alice"), bob: a.register(owner, "bob"), ch: a.createChannel(owner, "games", "text")}
}

func roundBody(text string, extra map[string]any) map[string]any {
	body := map[string]any{"text": text, "start_time": inFuture(3 * time.Hour), "needed": 2}
	for k, v := range extra {
		body[k] = v
	}
	return body
}

func askRound(t *testing.T, c *client, ch uuid.UUID, text string, extra map[string]any) core.Message {
	t.Helper()
	res := c.post("/api/channels/"+ch.String()+"/rounds", roundBody(text, extra))
	wantStatus(t, "ask a round", res, http.StatusCreated)
	var m core.Message
	res.decode(t, &m)
	if m.Round == nil {
		t.Fatalf("no round on the message: %s", res.body)
	}
	return m
}

func roundPath(m core.Message, what string) string {
	return "/api/channels/" + m.ChannelID.String() + "/messages/" + m.ID.String() + "/round/" + what
}

func sayIn(c *client, m core.Message, in bool) response {
	return c.put(roundPath(m, "answer"), map[string]any{"in": in})
}

func roundOf(t *testing.T, what string, res response) core.Round {
	t.Helper()
	wantStatus(t, what, res, http.StatusOK)
	var r core.Round
	res.decode(t, &r)
	return r
}

func TestARoundIsAskedAnsweredAndCalledOff(t *testing.T) {
	f := newRoundFixture(t, false)
	talk := f.a.createChannel(f.owner, "lounge", "voice")
	m := askRound(t, f.alice, f.ch, "Among Us?", map[string]any{"talk_id": talk})
	if r := m.Round; m.Content != "Among Us?" || r.Needed != 2 || r.State != "open" || r.In == nil || len(r.In) != 0 || r.TalkID == nil || *r.TalkID != talk {
		t.Fatalf("asked: %+v", r)
	}
	f.a.events.Take()
	if r := roundOf(t, "bob is in", sayIn(f.bob, m, true)); len(r.In) != 1 || r.In[0] != f.bob.user.ID {
		t.Fatalf("after bob: %+v", r)
	}
	for _, e := range f.a.events.Take() {
		if u, ok := e.Payload.(round.Update); !ok || e.ChannelID != f.ch || u.MessageID != m.ID || len(u.Round.In) != 1 {
			t.Errorf("told the channel: %+v", e)
		}
	}
	var msgs []core.Message
	f.owner.get("/api/channels/"+f.ch.String()+"/messages").decode(t, &msgs)
	if len(msgs) != 1 || msgs[0].Round == nil || len(msgs[0].Round.In) != 1 {
		t.Fatalf("the list: %+v", msgs)
	}

	wantStatus(t, "bob goes ahead", f.bob.post(roundPath(m, "go"), nil), http.StatusForbidden)
	wantStatus(t, "the Owner calls it off", f.owner.post(roundPath(m, "cancel"), nil), http.StatusForbidden)
	if r := roundOf(t, "alice goes ahead", f.alice.post(roundPath(m, "go"), nil)); r.Needed != 1 {
		t.Fatalf("after going ahead: %+v", r)
	}
	if r := roundOf(t, "alice calls it off", f.alice.post(roundPath(m, "cancel"), nil)); r.State != "called_off" {
		t.Fatalf("called off: %+v", r)
	}
	wantStatus(t, "an answer too late", sayIn(f.bob, m, false), http.StatusConflict)
}

func TestARoundKeepsTheRulesOfMessages(t *testing.T) {
	f := newRoundFixture(t, false)
	m := askRound(t, f.alice, f.ch, "Among Us?", nil)
	base := "/api/channels/" + f.ch.String()
	edit := f.alice.put(base+"/messages/"+m.ID.String(), map[string]any{"content": "Chess?"})
	if edit.status != http.StatusBadRequest || !strings.Contains(string(edit.body), "a round cannot be edited") {
		t.Errorf("edit: %d %s", edit.status, edit.body)
	}
	other := f.a.createChannel(f.owner, "other", "text")
	elsewhere := m
	elsewhere.ChannelID = other
	wantStatus(t, "through another channel", sayIn(f.bob, elsewhere, true), http.StatusNotFound)
	plain := core.Message{ID: f.a.send(f.alice, f.ch, "hello"), ChannelID: f.ch}
	wantStatus(t, "a plain message", sayIn(f.bob, plain, true), http.StatusNotFound)
	forum := f.a.createChannel(f.owner, "ideas", "forum")
	wantStatus(t, "in a forum", f.alice.post("/api/channels/"+forum.String()+"/rounds", roundBody("x", nil)), http.StatusBadRequest)
	dm := f.alice.mustDM(t, f.bob).ID
	wantStatus(t, "in a conversation", f.alice.post("/api/channels/"+dm.String()+"/rounds", roundBody("x", nil)), http.StatusBadRequest)
	wantStatus(t, "slow mode", f.owner.patch("/api/admin/channels/"+f.ch.String(), map[string]any{"slow_mode_seconds": 600}), http.StatusOK)
	wantStatus(t, "the first in slow mode", f.bob.post(base+"/rounds", roundBody("x", nil)), http.StatusCreated)
	wantStatus(t, "the second in slow mode", f.bob.post(base+"/rounds", roundBody("x", nil)), http.StatusTooManyRequests)

	// Hidden, the round does not exist for them, whatever they try.
	wantStatus(t, "hide", putOverwrites(f.owner, "channels", f.ch, overwrite("role", everyoneID(t, f.owner), 0, perm.ViewChannel)), http.StatusNoContent)
	missing := core.Message{ID: uuid.New(), ChannelID: uuid.New()}
	for what, send := range map[string]func(core.Message) response{
		"answer": func(m core.Message) response { return sayIn(f.bob, m, true) },
		"go":     func(m core.Message) response { return f.alice.post(roundPath(m, "go"), nil) },
		"cancel": func(m core.Message) response { return f.alice.post(roundPath(m, "cancel"), nil) },
		"ask": func(m core.Message) response {
			return f.bob.post("/api/channels/"+m.ChannelID.String()+"/rounds", roundBody("x", nil))
		},
	} {
		hidden, none := send(m), send(missing)
		if hidden.status != http.StatusNotFound || hidden.status != none.status || string(hidden.body) != string(none.body) {
			t.Errorf("%s in a hidden channel: %d %s, in none: %d %s", what, hidden.status, hidden.body, none.status, none.body)
		}
	}
}

func TestARoundRequestThatMakesNoSense(t *testing.T) {
	f := newRoundFixture(t, false)
	m := askRound(t, f.alice, f.ch, "Among Us?", nil)
	base := "/api/channels/" + f.ch.String()
	for what, res := range map[string]response{
		"a channel that is no id":   f.bob.post("/api/channels/x/rounds", roundBody("x", nil)),
		"a message that is no id":   f.bob.put(base+"/messages/x/round/answer", map[string]any{"in": true}),
		"an answer in no channel":   f.bob.put("/api/channels/x/messages/"+m.ID.String()+"/round/answer", map[string]any{"in": true}),
		"an answer that is no yes":  f.bob.put(roundPath(m, "answer"), map[string]any{"in": "maybe"}),
		"a field nobody knows":      f.bob.post(base+"/rounds", roundBody("x", map[string]any{"place": "here"})),
		"a start that is no moment": f.bob.post(base+"/rounds", roundBody("x", map[string]any{"start_time": "tonight"})),
		"no start":                  f.bob.post(base+"/rounds", map[string]any{"text": "x", "needed": 1}),
	} {
		wantStatus(t, what, res, http.StatusBadRequest)
	}
}

func TestAMemberChangesRoundsThirtyTimesAMinute(t *testing.T) {
	f := newRoundFixture(t, false)
	m := askRound(t, f.alice, f.ch, "Among Us?", nil)
	for i := range 30 {
		wantStatus(t, fmt.Sprint("answer ", i), sayIn(f.bob, m, i%2 == 0), http.StatusOK)
	}
	if res := sayIn(f.bob, m, true); res.status != http.StatusTooManyRequests || res.header.Get("Retry-After") == "" {
		t.Errorf("answer 31: %d %s", res.status, res.body)
	}
	wantStatus(t, "somebody else", sayIn(f.owner, m, true), http.StatusOK)
}

func TestAGuestReadsTheQuestionAndNothingOfTheRound(t *testing.T) {
	openEverything(t)
	f := newRoundFixture(t, true)
	max, _ := comeIn(t, f.a, makeGuestLink(t, f.owner, map[string]any{"channel_id": f.ch}).Code, "Max")
	live := max.hopIn()
	m := askRound(t, f.alice, f.ch, "Among Us?", nil)
	wantStatus(t, "bob is in", sayIn(f.bob, m, true), http.StatusOK)
	roundOf(t, "call off", f.alice.post(roundPath(m, "cancel"), nil))
	postAs(t, f.alice, f.ch, map[string]any{"content": "the last word"})
	frames := live.until("the last word")
	if kinds := typesOf(frames); strings.Join(kinds, " ") != events.GuestMessageCreate+" "+events.GuestMessageCreate {
		t.Errorf("the guest was sent %v", kinds)
	}
	list := string(max.get("/api/guest/messages").body)
	if !strings.Contains(list, "Among Us?") {
		t.Fatalf("the guest does not read the question: %s", list)
	}
	for _, said := range append(frames, list) {
		if strings.Contains(said, "round") || strings.Contains(said, "needed") || strings.Contains(said, f.bob.user.ID.String()) {
			t.Errorf("the guest learns of the round: %s", said)
		}
	}
}

func TestABotSeesARoundAndCannotTakePart(t *testing.T) {
	t.Cleanup(core.SetRoundsForTests(true))
	f := newBotFixture(t, true)
	wantStatus(t, "intents", f.owner.patch(f.botPath, map[string]any{"allowed_intents": allBotIn}), http.StatusOK)
	g := f.dialGW("Bot " + f.token.Secret)
	g.identify("", allBotIn)
	m := askRound(t, f.owner, f.open, "Among Us?", nil)
	for {
		if name, _, raw, ok := g.dispatch(patience); !ok {
			t.Fatal("the bot was not told")
		} else if name == "MESSAGE_CREATE" {
			var got core.Message
			if err := json.Unmarshal(raw, &got); err != nil || got.ID != m.ID || got.Round == nil || got.Round.Needed != 2 {
				t.Fatalf("told the bot: %s", raw)
			}
			break
		}
	}
	if res := f.client.get(botPath(f.open, "/messages")); !strings.Contains(string(res.body), `"needed":2`) {
		t.Errorf("the bot reads %d %s", res.status, res.body)
	}
	for path, want := range map[string]int{
		"/api/channels/" + f.open.String() + "/rounds": http.StatusUnauthorized,
		roundPath(m, "go"):         http.StatusUnauthorized,
		botPath(f.open, "/rounds"): http.StatusNotFound,
	} {
		wantStatus(t, path, f.client.req(http.MethodPost, path, roundBody("x", nil), map[string]string{"Origin": f.a.origin()}), want)
	}
}

// Push, notice and open app together, on a server with a fake push service.
func TestWhoSaidYesHearsWhatBecomesOfARound(t *testing.T) {
	t.Cleanup(core.SetRoundsForTests(true))
	fake := newFakePushService(t)
	a := newAppWithDeps(t, true, nil, func(d *Deps) { d.PushClient = fake })
	owner := a.seedAdmin()
	alice, bob := a.register(owner, "alice"), a.register(owner, "bob")
	ch := a.createChannel(owner, "games", "text")
	m := askRound(t, bob, ch, "Among Us?", map[string]any{"needed": 1})
	for name, c := range map[string]*client{"/alice-phone": alice, "/bob-phone": bob} {
		wantStatus(t, "device", c.post("/api/push/subscriptions", subscription(t, name)), http.StatusCreated)
	}
	live := alice.dialLiveWS(a.origin())
	roundOf(t, "alice is in", sayIn(alice, m, true))
	if _, ok := live.expect("system_notices_changed", patience); !ok {
		t.Error("the open app was not told of the notice")
	}
	waitFor(t, "the pushes of enough people, to both", func() bool { return len(fake.received()) == 2 })
	if got := noticesOf(t, alice); len(got.Items) != 1 || got.Unread != 1 || got.Items[0].Kind != "round_ready" || got.Items[0].ActorName != "" {
		t.Errorf("alice's notices: %+v", got)
	}
	// A moderator deletes the message: the next tick treats it as called off.
	wantStatus(t, "delete", owner.delete("/api/channels/"+ch.String()+"/messages/"+m.ID.String()), http.StatusNoContent)
	if err := a.router.Rounds.Tick(t.Context()); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the push of the call-off", func() bool { return len(fake.received()) == 3 })
	if got := noticesOf(t, alice); len(got.Items) != 2 || got.Items[0].Kind != "round_off" {
		t.Errorf("alice's notices: %+v", got)
	}
	if got := noticesOf(t, bob); len(got.Items) != 1 || got.Items[0].Kind != "round_ready" {
		t.Errorf("the notices of bob, who asked: %+v", got)
	}
}

func TestShutRoundsLookLikeNothing(t *testing.T) {
	f := newRoundFixture(t, false)
	m := askRound(t, f.alice, f.ch, "Among Us?", nil)
	if h := string(f.a.anon().get("/api/health").body); !strings.Contains(h, `"messages.rounds"`) {
		t.Errorf("open, and the server does not say so: %s", h)
	}
	core.SetRoundsForTests(false)
	if list := string(f.alice.get("/api/channels/" + f.ch.String() + "/messages").body); !strings.Contains(list, "Among Us?") || strings.Contains(list, `"round"`) {
		t.Errorf("a shut flag still shows the round: %s", list)
	}
	if h := string(f.a.anon().get("/api/health").body); strings.Contains(h, "rounds") {
		t.Errorf("shut, and the server names it: %s", h)
	}

	off := newApp(t, false)
	admin := off.seedAdmin()
	ch := off.createChannel(admin, "general", "text")
	m.ChannelID = ch
	unknown := "/api/channels/" + ch.String() + "/nothing-here"
	for _, r := range []apiRoute{{http.MethodPost, "/api/channels/" + ch.String() + "/rounds"}, {http.MethodPut, roundPath(m, "answer")},
		{http.MethodPost, roundPath(m, "go")}, {http.MethodPost, roundPath(m, "cancel")}} {
		got, want := admin.do(r.method, r.pattern, r.body(), nil), admin.do(r.method, unknown, r.body(), nil)
		if got.status != want.status || string(got.body) != string(want.body) {
			t.Errorf("%s: %d %s, an unknown page: %d %s", r, got.status, got.body, want.status, want.body)
		}
	}
}

func TestWireFormatOfRoundEvents(t *testing.T) {
	t.Cleanup(core.SetRoundsForTests(true))
	w := newWireWorld(t, "event_wire_rounds")
	res := w.alice.post("/api/channels/"+w.ch.String()+"/rounds", roundBody("Among Us?", nil))
	var m core.Message
	res.decode(t, &m)
	w.step("round", res)
	w.step("answer", sayIn(w.bob, m, true))
	w.step("go ahead", w.alice.post(roundPath(m, "go"), nil))
	w.step("called off", w.alice.post(roundPath(m, "cancel"), nil))
}
