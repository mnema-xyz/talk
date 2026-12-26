//go:build integration

package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"

	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/guest"
)

func waitState(t *testing.T, what string, res response, status int) guest.WaitAnswer {
	t.Helper()
	wantStatus(t, what, res, status)
	var out guest.WaitAnswer
	res.decode(t, &out)
	return out
}

// knock goes to the door of a link that asks and is told to wait.
func knock(t *testing.T, a *app, code, name string) (c *client, handle map[string]any) {
	t.Helper()
	c = a.anon()
	var answer guest.CheckAnswer
	checkCode(t, c, code).decode(t, &answer)
	if !answer.Ask || answer.Place != nil {
		t.Fatalf("the check of a link that asks: %+v", answer)
	}
	out := waitState(t, "enter", c.post("/api/guest/enter", map[string]any{"ticket": answer.Ticket, "name": name}), http.StatusAccepted)
	if out.State != "waiting" || len(out.Wait) != 32 {
		t.Fatalf("told to wait with %+v", out)
	}
	wantStatus(t, "waiting is no visit", c.get("/api/guest/me"), http.StatusUnauthorized)
	return c, map[string]any{"wait": out.Wait}
}

func (w *wsConn) guestQuestion() wire.GuestRequest {
	w.t.Helper()
	raw, ok := w.expect(events.GuestRequest, patience)
	var q wire.GuestRequest
	if err := json.Unmarshal(raw, &q); !ok || err != nil {
		w.t.Fatalf("no question reached the member: %s, %v", raw, err)
	}
	return q
}

func TestAMemberInTheTalkLetsSomebodyInOrNot(t *testing.T) {
	openEverything(t)
	a := newApp(t, false)
	owner := a.seedAdmin()
	outside := a.quickMember(owner, "anna")
	talk := a.createChannel(owner, "lounge", "voice")
	l := makeGuestLink(t, owner, map[string]any{"channel_id": talk, "ask": true})
	seated := owner.seat(talk)

	max, handle := knock(t, a, l.Code, "Max")
	q := seated.guestQuestion()
	if q.Name != "Max" || q.ChannelID != talk || q.Scope != "talk" {
		t.Fatalf("the question: %+v", q)
	}
	if out := waitState(t, "nobody answered", max.post("/api/guest/wait", handle), http.StatusAccepted); out != (guest.WaitAnswer{State: "waiting"}) {
		t.Errorf("waiting is answered with %+v", out)
	}
	answer := "/api/guest-requests/" + q.ID.String()
	wantStatus(t, "a member who is not in the Talk", outside.post(answer, map[string]any{"allow": true}), http.StatusNotFound)
	wantStatus(t, "neither yes nor no", owner.post(answer, map[string]any{}), http.StatusBadRequest)
	wantStatus(t, "yes", owner.post(answer, map[string]any{"allow": true}), http.StatusNoContent)
	if _, ok := seated.expect(events.GuestRequestDone, patience); !ok {
		t.Error("the question stays on the screen")
	}
	wantStatus(t, "a second answer", owner.post(answer, map[string]any{"allow": false}), http.StatusNotFound)
	res := max.post("/api/guest/wait", handle)
	wantStatus(t, "let in", res, http.StatusCreated)
	var me guest.Me
	res.decode(t, &me)
	if me.Name != "Max" || me.ChannelID != talk {
		t.Errorf("the visit: %+v", me)
	}
	wantStatus(t, "the cookie counts", max.get("/api/guest/me"), http.StatusOK)

	wantStatus(t, "an answer to no id", owner.post("/api/guest-requests/x", map[string]any{"allow": true}), http.StatusBadRequest)
	wantStatus(t, "an answer that is none", owner.post(answer, map[string]any{"allow": "yes"}), http.StatusBadRequest)
	wantStatus(t, "asking with something else", max.post("/api/guest/wait", map[string]any{"handle": "x"}), http.StatusBadRequest)

	mia, handle := knock(t, a, l.Code, "Mia")
	wantStatus(t, "a guest answers", max.post("/api/guest-requests/"+seated.guestQuestion().ID.String(), map[string]any{"allow": true}), http.StatusUnauthorized)
	wantStatus(t, "closing the link", owner.delete(guestLinks+"/"+l.ID.String()), http.StatusNoContent)
	for range 2 {
		if out := waitState(t, "closed", mia.post("/api/guest/wait", handle), http.StatusConflict); out != (guest.WaitAnswer{State: "closed"}) {
			t.Errorf("a closed link is answered with %+v", out)
		}
	}
	if out := waitState(t, "unknown", mia.post("/api/guest/wait", map[string]any{"wait": "x"}), http.StatusConflict); out != (guest.WaitAnswer{State: "no_answer"}) {
		t.Errorf("an unknown handle is answered with %+v", out)
	}
}

// Let in and sent away before the page came: it is over, and says so.
func TestALinkThatClosesAfterTheYesEndsTheWait(t *testing.T) {
	openEverything(t)
	a := newApp(t, true)
	owner := a.seedAdmin()
	l := makeGuestLink(t, owner, map[string]any{"channel_id": a.createChannel(owner, "general", "text"), "ask": true})
	page := owner.dialLiveWS(a.origin())
	max, handle := knock(t, a, l.Code, "Max")
	wantStatus(t, "yes", owner.post("/api/guest-requests/"+page.guestQuestion().ID.String(), map[string]any{"allow": true}), http.StatusNoContent)
	wantStatus(t, "closing the link", owner.delete(guestLinks+"/"+l.ID.String()), http.StatusNoContent)
	if out := waitState(t, "too late", max.post("/api/guest/wait", handle), http.StatusConflict); out != (guest.WaitAnswer{State: "closed"}) {
		t.Errorf("the page is told %+v", out)
	}
}

func TestAPageThatAsksTooOftenHasToWait(t *testing.T) {
	openEverything(t)
	a := newApp(t, true)
	owner := a.seedAdmin()
	l := makeGuestLink(t, owner, map[string]any{"channel_id": a.createChannel(owner, "general", "text"), "ask": true})
	max, handle := knock(t, a, l.Code, "Max")
	for i := range 40 {
		wantStatus(t, fmt.Sprint("turn ", i), max.post("/api/guest/wait", handle), http.StatusAccepted)
	}
	res := max.post("/api/guest/wait", handle)
	wantStatus(t, "one more in the same minute", res, http.StatusTooManyRequests)
	if res.header.Get("Retry-After") == "" {
		t.Error("the page is not told how long")
	}
}
