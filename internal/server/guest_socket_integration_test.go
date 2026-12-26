//go:build integration

package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/guest"
	"github.com/mnema-xyz/talk/v4/internal/guestchat"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

const (
	guestSocket = "/api/guest/ws"
	// patience is how long something may take on a busy machine.
	patience = 20 * time.Second
)

// hopIn opens the socket of a guest, as far as the first word about their rights.
func (c *client) hopIn() *wsConn {
	c.a.t.Helper()
	w, res, err := c.dialPath(c.a.origin(), guestSocket)
	if err != nil {
		c.a.t.Fatalf("a guest cannot connect: %v %v", err, res)
	}
	if raw, ok := w.expect(events.GuestState, patience); !ok || strings.Contains(string(raw), "ended") {
		c.a.t.Fatalf("a guest is not greeted: %s", raw)
	}
	return w
}

// until collects what the connection is sent, as "type payload", up to and with
// the first one that holds mark.
func (w *wsConn) until(mark string) []string {
	w.t.Helper()
	var got []string
	timeout := time.After(patience)
	for {
		select {
		case ev, ok := <-w.events:
			if !ok {
				w.t.Fatalf("the connection ended before %q: %v", mark, got)
			}
			got = append(got, ev.Type+" "+string(ev.Payload))
			if strings.Contains(got[len(got)-1], mark) {
				return got
			}
		case <-timeout:
			w.t.Fatalf("no %q within %v: %v", mark, patience, got)
		}
	}
}

func typesOf(frames []string) (out []string) {
	for _, f := range frames {
		out = append(out, strings.SplitN(f, " ", 2)[0])
	}
	return out
}

type place struct {
	scope   perm.GuestKind
	channel uuid.UUID
	link    map[string]any
	// answer is what makes a new message one of this place.
	answer map[string]any
}

// guestPlaces makes one place of every kind.
func guestPlaces(t *testing.T, a *app, owner *client) []place {
	talk, chat, forum := a.createChannel(owner, "lounge", "voice"), a.createChannel(owner, "general", "text"), a.createChannel(owner, "travel", "forum")
	post := newForumPost(t, owner, forum, "Trip to Rome")
	return []place{
		{perm.GuestTalk, talk, map[string]any{"channel_id": talk}, map[string]any{}},
		{perm.GuestChat, chat, map[string]any{"channel_id": chat}, map[string]any{}},
		{perm.GuestPost, forum, map[string]any{"channel_id": forum, "post_id": post}, map[string]any{"parent_id": post}},
	}
}

func with(m map[string]any, key string, value any) map[string]any {
	out := map[string]any{key: value}
	for k, v := range m {
		out[k] = v
	}
	return out
}

// seat puts a member into a Talk: guests are never let into an empty one.
func (c *client) seat(talk uuid.UUID) *wsConn {
	c.a.t.Helper()
	w := c.dialLiveWS(c.a.origin())
	w.send(events.ClientVoiceJoin, voiceJoin(talk))
	if _, ok := w.expect("media_room", patience); !ok {
		c.a.t.Fatal("the member is not seated")
	}
	return w
}

// Everything that goes on around a guest while they are there, in every kind of
// place. PLANTED stands wherever they must not look.
func TestAGuestHearsOfTheMessagesOfTheirPlaceAndOfNothingElse(t *testing.T) {
	openEverything(t)
	a := newApp(t, true)
	owner := a.seedAdmin()
	anna := a.quickMember(owner, "anna")
	places := guestPlaces(t, a, owner)
	owner.seat(places[0].channel)
	elsewhere := a.createChannel(owner, "PLANTED-channel", "text")
	createRole(t, owner, "PLANTED role", 0)
	for _, p := range places {
		t.Run(string(p.scope), func(t *testing.T) {
			a.t, owner.a.t = t, t
			path := "/api/channels/" + p.channel.String() + "/messages"
			var before uuid.UUID
			if p.scope == perm.GuestPost {
				before = newForumPost(t, owner, p.channel, "PLANTED post")
			} else {
				before = postAs(t, owner, p.channel, map[string]any{"content": "PLANTED before"})
			}
			max, _ := comeIn(t, a, makeGuestLink(t, owner, p.link).Code, "Max")
			w := max.hopIn()
			if p.scope == perm.GuestTalk {
				w.send(events.ClientVoiceJoin, voiceJoin(p.channel))
				w.until("media_room")
			}

			// Nothing of this is theirs.
			theirs := postAs(t, owner, elsewhere, map[string]any{"content": "PLANTED elsewhere"})
			postAs(t, owner, p.channel, map[string]any{"content": "PLANTED thread", "parent_id": before})
			wantStatus(t, "edit", owner.put(path+"/"+before.String(), map[string]any{"content": "PLANTED again"}), http.StatusOK)
			wantStatus(t, "react", owner.post("/api/messages/"+before.String()+"/reactions", map[string]any{"emoji": "👍"}), http.StatusOK)
			wantStatus(t, "delete elsewhere", owner.delete("/api/channels/"+elsewhere.String()+"/messages/"+theirs.String()), http.StatusNoContent)
			wantStatus(t, "delete", owner.delete(path+"/"+before.String()), http.StatusNoContent)
			a.quickMember(owner, "planted_"+string(p.scope))
			a.createChannel(owner, "PLANTED-"+string(p.scope), "text")

			// This is.
			hello := postAs(t, anna, p.channel, with(p.answer, "content", "hello @owner and @anna"))
			wantStatus(t, "edit", anna.put(path+"/"+hello.String(), map[string]any{"content": "hello again @owner"}), http.StatusOK)
			wantStatus(t, "react", owner.post("/api/messages/"+hello.String()+"/reactions", map[string]any{"emoji": "🎉"}), http.StatusOK)
			wantStatus(t, "delete", anna.delete(path+"/"+hello.String()), http.StatusNoContent)
			mine := writeAsGuest(t, max, map[string]any{"text": "the end"})

			got := w.until("the end")
			raw := strings.Join(got, "\n")
			for _, hidden := range []string{"PLANTED", "planted", `"username":"a`, `"username":"o`, `"username":"g`, before.String(), theirs.String(), `@owner"`, "owner@"} {
				if strings.Contains(raw, hidden) {
					t.Errorf("the guest is sent %q:\n%s", hidden, raw)
				}
			}
			var messages []string
			for _, f := range got {
				if strings.HasPrefix(f, "guest_message_") {
					messages = append(messages, f)
				}
			}
			want := []string{events.GuestMessageCreate, events.GuestMessageUpdate, events.GuestMessageReaction, events.GuestMessageDelete, events.GuestMessageCreate}
			if types := typesOf(messages); !slices.Equal(types, want) {
				t.Fatalf("the guest hears of %v, want %v\n%s", types, want, raw)
			}
			var m guestchat.Message
			if err := json.Unmarshal([]byte(strings.SplitN(messages[4], " ", 2)[1]), &m); err != nil || m.ID != mine.ID || !m.Author.IsGuest || m.Author.Name != "Max" {
				t.Errorf("the guest's own message: %+v %v", m, err)
			}
			if !strings.Contains(messages[2], `"count":1,"mine":false`) || !strings.Contains(messages[3], hello.String()) {
				t.Errorf("the reaction or the delete is wrong:\n%s\n%s", messages[2], messages[3])
			}
			wantStatus(t, "leave", max.post("/api/guest/leave", nil), http.StatusNoContent)
		})
	}
}

func TestAGuestInATalkSeesWhoIsThereAndNoSignInName(t *testing.T) {
	openEverything(t)
	a := newApp(t, true)
	owner := a.seedAdmin()
	talk, other := a.createChannel(owner, "lounge", "voice"), a.createChannel(owner, "PLANTED", "voice")
	anna, ben := a.quickMember(owner, "anna"), a.quickMember(owner, "ben")
	wantStatus(t, "a shown name", anna.put("/api/users/me/profile", map[string]any{"display_name": "Anna B.", "bio": "PLANTED"}), http.StatusOK)
	members := anna.seat(talk)
	ben.seat(other)
	max, me := comeIn(t, a, makeGuestLink(t, owner, map[string]any{"channel_id": talk}).Code, "Max")
	w := max.hopIn()
	w.send(events.ClientVoiceJoin, voiceJoin(talk))
	greeting := w.until(`"action":"join"`)
	ben.seat(talk)
	// Ben has his seat before the others hear of it: that and the answer to a
	// ping come on two ways.
	greeting = append(greeting, w.until(`"display_name":"ben"`)...)
	members.send(events.ClientVoiceMuteState, map[string]any{"muted": true})
	w.send(events.ClientPing, map[string]any{"t": 4711})
	all := strings.Join(append(greeting, w.until("4711")...), "\n")
	for _, hidden := range []string{"PLANTED", other.String(), `"username":"anna"`, `"username":"ben"`, "presence", `"username":"guest`} {
		if strings.Contains(all, hidden) {
			t.Errorf("the guest is sent %q:\n%s", hidden, all)
		}
	}
	for _, seen := range []string{"voice_snapshot", "voice_rooms", `"display_name":"Anna B."`, `"display_name":"ben"`, "media_room"} {
		if !strings.Contains(all, seen) {
			t.Errorf("the guest is not sent %q:\n%s", seen, all)
		}
	}
	joined := strings.Join(members.until(`"display_name":"Max"`), "\n")
	if !strings.Contains(joined, `"is_guest":true`) || !strings.Contains(joined, me.ID.String()) {
		t.Errorf("the member does not see that Max is a guest: %s", joined)
	}
	if n := a.router.Hub.OnlineCount(); n != 2 {
		t.Errorf("%d people are online, want the two members", n)
	}
}

// Whoever listens or reads in a Talk stands in its list. Connected without a
// seat, before and after it, a guest gets nothing of it on either way; the seat
// that is held after a short drop counts.
func TestAGuestOfATalkReadsAndWritesOnlyWhileTheyAreInIt(t *testing.T) {
	openEverything(t)
	a := newApp(t, true)
	owner := a.seedAdmin()
	talk := a.createChannel(owner, "lounge", "voice")
	owner.seat(talk)
	max, me := comeIn(t, a, makeGuestLink(t, owner, map[string]any{"channel_id": talk}).Code, "Max")
	post := func(text string) uuid.UUID { return postAs(t, owner, talk, map[string]any{"content": text}) }
	file := func() string {
		res := owner.upload("/api/channels/"+talk.String()+"/upload", "file", "a.png", "image/png", pngBytes, nil)
		wantStatus(t, "a file", res, http.StatusCreated)
		return a.mediaOf(res)
	}
	wantREST := func(when string, status int, message uuid.UUID, media string) {
		t.Helper()
		wantStatus(t, when+": reading", max.get("/api/guest/messages"), status)
		wantStatus(t, when+": a file", max.get("/api/guest/media/"+media), status)
		wantStatus(t, when+": reacting", max.post("/api/guest/messages/"+message.String()+"/reactions", map[string]any{"emoji": "👍"}), status)
		if status == http.StatusForbidden { // allowed, it would be one more message for the socket
			wantStatus(t, when+": writing", max.post("/api/guest/messages", map[string]any{"text": "x"}), status)
		}
		wantStatus(t, when+": their own state", max.get("/api/guest/me"), http.StatusOK)
	}
	// The messages of all places reach guests one after the other: once a guest
	// elsewhere has a later one, nothing of the Talk is still on its way.
	chat := a.createChannel(owner, "general", "text")
	mia, _ := comeIn(t, a, makeGuestLink(t, owner, map[string]any{"channel_id": chat}).Code, "Mia")
	elsewhere := mia.hopIn()
	settled := func(when string) {
		t.Helper()
		postAs(t, owner, chat, map[string]any{"content": "mark " + when})
		elsewhere.until("mark " + when)
	}
	nothing := func(when string, w *wsConn) {
		t.Helper()
		settled(when)
		w.send(events.ClientPing, map[string]any{"t": 4711})
		for _, f := range w.until("4711") {
			if !strings.HasPrefix(f, "pong ") {
				t.Errorf("%s the guest is sent %s", when, f)
			}
		}
	}

	w := max.hopIn()
	early, earlyFile := post("PLANTED before the seat"), file()
	wantREST("before the seat", http.StatusForbidden, early, earlyFile)
	w.send(events.ClientTyping, map[string]any{"channel_id": talk})
	nothing("before the seat", w)

	w.send(events.ClientVoiceJoin, voiceJoin(talk))
	got := strings.Join(w.until("media_room"), "\n")
	if !strings.Contains(got, "voice_snapshot") || !strings.Contains(got, owner.user.ID.String()) {
		t.Errorf("with the seat the guest does not learn who is there:\n%s", got)
	}
	during := post("in the Talk")
	if all := strings.Join(w.until("in the Talk"), "\n"); strings.Contains(all, "PLANTED") {
		t.Errorf("a message from before the seat comes late:\n%s", all)
	}
	wantREST("in the Talk", http.StatusOK, during, file())

	_ = w.conn.NetConn().Close() // the line drops, the seat is held
	for range w.events {
	}
	if !slices.Contains(a.router.Hub.VoiceMembers(talk), me.ID) {
		t.Fatal("the seat is not held")
	}
	wantREST("while the seat is held", http.StatusOK, during, file())
	w = max.hopIn()
	post("back again")
	w.until("back again")

	w.send(events.ClientVoiceJoin, voiceJoin(talk))
	w.until("media_room")
	w.send(events.ClientVoiceLeave, map[string]any{"channel_id": talk})
	w.send(events.ClientPing, map[string]any{"t": 4712})
	w.until("4712")
	late := post("PLANTED after the seat")
	wantREST("after the seat", http.StatusForbidden, late, file())
	nothing("after the seat", w)
}

func (w *wsConn) takeSeat(talk uuid.UUID) {
	w.t.Helper()
	w.send(events.ClientVoiceJoin, voiceJoin(talk))
	w.until("media_room")
}

func (w *wsConn) giveUpSeat(talk uuid.UUID) {
	w.t.Helper()
	w.send(events.ClientVoiceLeave, map[string]any{"channel_id": talk})
	w.send(events.ClientPing, map[string]any{"t": 4712})
	w.until("4712")
}

// Nobody waits outside and reads later what was said without them: a guest of a
// Talk reads from the seat they have on. A drop does not end it, leaving does.
func TestAGuestOfATalkReadsFromTheirSeatOn(t *testing.T) {
	openEverything(t)
	a := newApp(t, true)
	owner := a.seedAdmin()
	talk := a.createChannel(owner, "lounge", "voice")
	owner.seat(talk)
	max, _ := comeIn(t, a, makeGuestLink(t, owner, map[string]any{"channel_id": talk}).Code, "Max")
	say := func(text string) uuid.UUID { return postAs(t, owner, talk, map[string]any{"content": text}) }
	reads := func(when, want string) {
		t.Helper()
		if got := texts(guestMessages(t, max)); got != want {
			t.Errorf("%s the guest reads %q, want %q", when, got, want)
		}
	}
	w := max.hopIn()
	before := say("before")
	oldFile := owner.upload("/api/channels/"+talk.String()+"/upload", "file", "a.png", "image/png", pngBytes, nil)
	wantStatus(t, "a file", oldFile, http.StatusCreated)

	w.takeSeat(talk)
	reads("just seated", "")
	first := say("first")
	postAs(t, owner, talk, map[string]any{"content": "an answer", "reply_to_id": before})
	wantStatus(t, "edit", owner.put("/api/channels/"+talk.String()+"/messages/"+before.String(), map[string]any{"content": "before, changed"}), http.StatusOK)
	say("now")
	if all := strings.Join(w.until(`"now"`), "\n"); strings.Contains(all, "before") || strings.Contains(all, `"quote"`) {
		t.Errorf("the socket tells of something older than the seat:\n%s", all)
	}
	reads("in the Talk", "first | an answer | now")
	if q := guestMessages(t, max)[1].Quote; q != nil {
		t.Errorf("an answer quotes something older than the seat: %+v", q)
	}
	wantStatus(t, "an older file", max.get("/api/guest/media/"+a.mediaOf(oldFile)), http.StatusNotFound)
	wantStatus(t, "an older message", max.post("/api/guest/messages/"+before.String()+"/reactions", map[string]any{"emoji": "👍"}), http.StatusNotFound)

	_ = w.conn.NetConn().Close() // the line drops, the seat is held
	for range w.events {
	}
	say("during the drop")
	w = max.hopIn()
	reads("connected again", "first | an answer | now | during the drop")
	w.takeSeat(talk)
	reads("seated again", "first | an answer | now | during the drop")

	w.giveUpSeat(talk)
	say("without them")
	w.takeSeat(talk)
	wantStatus(t, "edit", owner.put("/api/channels/"+talk.String()+"/messages/"+first.String(), map[string]any{"content": "first, changed"}), http.StatusOK)
	say("back")
	if all := strings.Join(w.until(`"back"`), "\n"); strings.Contains(all, "without them") || strings.Contains(all, "first") {
		t.Errorf("the socket tells of something from before the return:\n%s", all)
	}
	reads("back in the Talk", "back")
}

// Three of a link type without end. That must not cost a fourth, whose line
// dropped, the seat.
func TestGuestsWhoTypeKeepNobodyOfTheirLinkOut(t *testing.T) {
	openEverything(t)
	a := newApp(t, true)
	owner := a.seedAdmin()
	talk := a.createChannel(owner, "lounge", "voice")
	owner.seat(talk)
	link := makeGuestLink(t, owner, map[string]any{"channel_id": talk})
	max, _ := comeIn(t, a, link.Code, "Max")
	w := max.hopIn()
	w.takeSeat(talk)
	for a.router.Hub.Guests.MakeNoise(link.ID) == nil { // what they all may make is used up
	}
	_ = w.conn.NetConn().Close()
	for range w.events {
	}
	w = max.hopIn()
	w.send(events.ClientVoiceJoin, voiceJoin(talk))
	if got := strings.Join(w.until(`{"channel_id":"`+talk.String()+`"`), "\n"); strings.Contains(got, "voice_kicked") {
		t.Errorf("refused the seat: %s", got)
	}
	// Coming and going has an end all the same.
	for n := 0; a.router.Hub.Guests.MayMove(link.ID) == nil; n++ {
		if n > 10 {
			t.Fatal("joining has no limit")
		}
	}
}

// ending is one way a visit ends while the guest is connected.
type ending struct {
	why string
	act func(t *testing.T, s endingScene) response
	// poke: nobody tells the server that something happened, the sweep that
	// runs every minute finds it. The test has it look at once.
	poke bool
}

type endingScene struct {
	a                *app
	owner, host, max *client
	guest, link      uuid.UUID
	place            place
}

func (s endingScene) user(id uuid.UUID) string { return "/api/admin/users/" + id.String() }

var endingWays = map[string]ending{
	"the guest leaves": {wire.GuestLeft, func(_ *testing.T, s endingScene) response { return s.max.post("/api/guest/leave", nil) }, false},
	"the link is closed": {wire.GuestLinkClosed, func(_ *testing.T, s endingScene) response {
		return s.host.delete(guestLinks + "/" + s.link.String())
	}, false},
	"removed by the host": {wire.GuestRemoved, func(_ *testing.T, s endingScene) response {
		return s.host.delete("/api/guests/" + s.guest.String())
	}, false},
	"sent out of the Talk": {wire.GuestRemoved, func(_ *testing.T, s endingScene) response {
		return s.owner.post(s.user(s.guest)+"/kick", map[string]any{"reason": "x"})
	}, false},
	"banned": {wire.GuestRemoved, func(_ *testing.T, s endingScene) response {
		return s.owner.post(s.user(s.guest)+"/ban", map[string]any{"reason": "x"})
	}, false},
	// The connections close before a word: the page learns it when it asks.
	"disabled": {"", func(_ *testing.T, s endingScene) response {
		return s.owner.post(s.user(s.guest)+"/disable", nil)
	}, false},
	"the host is banned": {wire.GuestOver, func(_ *testing.T, s endingScene) response {
		return s.owner.post(s.user(s.host.user.ID)+"/ban", map[string]any{"reason": "x"})
	}, false},
	"the host is disabled": {wire.GuestOver, func(_ *testing.T, s endingScene) response {
		return s.owner.post(s.user(s.host.user.ID)+"/disable", nil)
	}, false},
	"the host is in timeout": {wire.GuestOver, func(_ *testing.T, s endingScene) response {
		return s.owner.post(s.user(s.host.user.ID)+"/timeout", map[string]any{"duration_seconds": 3600})
	}, false},
	"the host deletes the account": {wire.GuestOver, func(_ *testing.T, s endingScene) response {
		return s.host.post("/api/users/me/delete", map[string]any{"current_password": "member-password-123"})
	}, false},
	"nobody may invite any more": {wire.GuestOver, func(t *testing.T, s endingScene) response {
		return s.owner.patch("/api/admin/roles/"+everyoneRole(t, s.a).String(), map[string]any{"permissions": int64(perm.DefaultEveryone &^ perm.CreateMemberInvites)})
	}, false},
	"guest links are switched off": {wire.GuestOver, func(_ *testing.T, s endingScene) response {
		return s.owner.put("/api/admin/guests/settings", map[string]any{"enabled": false, "who": "create_invites"})
	}, false},
	"the channel is deleted": {wire.GuestOver, func(_ *testing.T, s endingScene) response {
		return s.owner.delete("/api/admin/channels/" + s.place.channel.String())
	}, false},
	"twelve hours": {wire.GuestTimeOver, func(_ *testing.T, s endingScene) response {
		s.a.sql(`UPDATE guests SET entered_at = NOW() - INTERVAL '12 hours' WHERE user_id = $1`, s.guest)
		return response{status: http.StatusNoContent}
	}, true},
}

func everyoneRole(t *testing.T, a *app) (id uuid.UUID) {
	t.Helper()
	if err := a.db.QueryRow(t.Context(), `SELECT id FROM roles WHERE is_everyone`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// However a visit ends, the guest hears why at once, the connection closes, the
// seat is empty and nothing opens to them again.
func TestEveryEndOfAVisitClosesTheConnection(t *testing.T) {
	openEverything(t)
	for name, way := range endingWays {
		for _, scope := range []perm.GuestKind{perm.GuestTalk, perm.GuestChat} {
			if name == "sent out of the Talk" && scope != perm.GuestTalk {
				continue
			}
			t.Run(name+"/"+string(scope), func(t *testing.T) {
				s := newEndingScene(t, scope)
				w := s.max.hopIn()
				if scope == perm.GuestTalk {
					w.send(events.ClientVoiceJoin, voiceJoin(s.place.channel))
					w.until("media_room")
				}
				if res := way.act(t, s); res.status >= http.StatusMultipleChoices {
					t.Fatalf("%d %s", res.status, res.body)
				}
				if way.poke {
					s.a.router.Hub.Guests.EndSoon("")
				}
				if way.why == "" {
					for range w.events { // until the connection closes
					}
					s.expectOver(w)
					return
				}
				got := w.until(`"ended"`)
				if last := got[len(got)-1]; !strings.Contains(last, `"ended":"`+way.why+`"`) {
					t.Errorf("the guest hears %s, want %q", last, way.why)
				}
				s.expectOver(w)
			})
		}
	}
}

func newEndingScene(t *testing.T, scope perm.GuestKind) endingScene {
	t.Helper()
	a := newApp(t, true)
	s := endingScene{a: a, owner: a.seedAdmin()}
	s.host = a.register(s.owner, "host")
	kind := map[perm.GuestKind]string{perm.GuestTalk: "voice", perm.GuestChat: "text"}[scope]
	s.place = place{scope: scope, channel: a.createChannel(s.owner, "place", kind)}
	if scope == perm.GuestTalk {
		s.owner.seat(s.place.channel)
	}
	l := makeGuestLink(t, s.host, map[string]any{"channel_id": s.place.channel})
	max, me := comeIn(t, a, l.Code, "Max")
	s.max, s.guest, s.link = max, me.ID, l.ID
	return s
}

// expectOver wants nothing but the end of the connection after the notice, and
// every door shut.
func (s endingScene) expectOver(w *wsConn) {
	t := s.a.t
	t.Helper()
	for closed := false; !closed; {
		select {
		case ev, ok := <-w.events:
			if closed = !ok; ok {
				t.Errorf("after the end the guest is sent %s %s", ev.Type, ev.Payload)
			}
		case <-time.After(patience):
			t.Fatal("the connection stays open")
		}
	}
	if in := s.a.router.Hub.VoiceMembers(s.place.channel); slices.Contains(in, s.guest) {
		t.Error("the guest is still in the Talk")
	}
	for end := time.Now().Add(patience); s.a.countRows(`SELECT COUNT(*) FROM guests WHERE user_id = $1 AND ended_at IS NULL`, s.guest) != 0; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("the visit is not ended in the database")
		}
	}
	wantStatus(t, "afterwards", s.max.get("/api/guest/me"), http.StatusUnauthorized)
	if _, res, err := s.max.dialPath(s.a.origin(), guestSocket); err == nil || res == nil || res.StatusCode != http.StatusUnauthorized {
		t.Errorf("connecting again: %v %v", res, err)
	}
}

// A guest writes, and a member writes to them, in the very moment in which the
// link is closed: what the guest wrote is stored before the end or refused, and
// after the notice nothing arrives.
func TestTheEndOfAVisitWhileMessagesAreOnTheirWay(t *testing.T) {
	openEverything(t)
	a := newApp(t, true)
	owner := a.seedAdmin()
	chat := a.createChannel(owner, "general", "text")
	for round := range 9 {
		l := makeGuestLink(t, owner, map[string]any{"channel_id": chat})
		max, me := comeIn(t, a, l.Code, "Max")
		w := max.hopIn()
		var all sync.WaitGroup
		written := make(chan int, 8)
		for i := range 4 {
			all.Go(func() {
				res := max.post("/api/guest/messages", map[string]any{"text": fmt.Sprintf("guest %d-%d", round, i)})
				if res.status != http.StatusCreated && res.status != http.StatusUnauthorized && res.status != http.StatusForbidden && res.status != http.StatusNotFound {
					t.Errorf("round %d: writing at the end: %d %s", round, res.status, res.body)
				}
				written <- res.status
			})
			all.Go(func() {
				owner.post("/api/channels/"+chat.String()+"/messages", map[string]any{"content": fmt.Sprintf("member %d-%d", round, i)})
			})
		}
		all.Go(func() {
			time.Sleep(time.Duration(round) * 2 * time.Millisecond)
			wantStatus(t, "close", owner.delete(guestLinks+"/"+l.ID.String()), http.StatusNoContent)
		})
		all.Wait()
		close(written)
		created := 0
		for status := range written {
			if status == http.StatusCreated {
				created++
			}
		}
		if late := a.countRows(`SELECT COUNT(*) FROM messages m JOIN guests g ON g.user_id = m.user_id WHERE m.user_id = $1 AND m.created_at > g.ended_at`, me.ID); late != 0 {
			t.Errorf("round %d: %d messages are newer than the end of the visit", round, late)
		}
		if n := a.countRows(`SELECT COUNT(*) FROM messages WHERE user_id = $1`, me.ID); n < created {
			t.Errorf("round %d: %d stored, %d confirmed", round, n, created)
		}
		w.until(`"ended"`)
		endingScene{a: a, max: max, guest: me.ID, place: place{channel: chat}}.expectOver(w)
		a.sql(`DELETE FROM audit_log`) // the maker's limit an hour counts there
		a.sql(`UPDATE guests SET entered_at = entered_at - INTERVAL '1 day'`)
	}
}

// An update of the server throws no guest out: the same cookie, the same guest,
// the same seat.
func TestGuestsAreBackAfterARestart(t *testing.T) {
	openEverything(t)
	a := newApp(t, true)
	owner := a.seedAdmin()
	talk := a.createChannel(owner, "lounge", "voice")
	owner.seat(talk)
	link := makeGuestLink(t, owner, map[string]any{"channel_id": talk})
	max, me := comeIn(t, a, link.Code, "Max")
	w := max.hopIn()
	w.send(events.ClientVoiceJoin, voiceJoin(talk))
	w.until("media_room")
	// Hours without a sign, as after a long outage: what counts is the time
	// since the server is back.
	a.sql(`UPDATE guests SET last_seen_at = NOW() - INTERVAL '3 hours'`)

	a.comeBack()
	a.router.Hub.Guests.EndSoon("") // a sweep right after the start
	w = max.hopIn()
	w.send(events.ClientVoiceJoin, voiceJoin(talk)) // before any member
	w.until("media_room")
	owner.seat(talk)
	w.until(owner.user.ID.String())
	var again struct{ ID uuid.UUID }
	max.get("/api/guest/me").decode(t, &again)
	if again.ID != me.ID || !slices.Contains(a.router.Hub.VoiceMembers(talk), me.ID) {
		t.Errorf("after the restart: %v in %v", again.ID, a.router.Hub.VoiceMembers(talk))
	}
	wantStatus(t, "write", max.post("/api/guest/messages", map[string]any{"text": "still here"}), http.StatusCreated)
	w.until("still here")
	wantStatus(t, "close", owner.delete(guestLinks+"/"+link.ID.String()), http.StatusNoContent)
	w.until(`"ended":"link_closed"`)
}

// All guests out, over the real server: who is inside hears it and is gone, the
// other administrators learn of the pause at once and nobody else does, and a
// restart ends nothing of it.
func TestAllGuestsOutReachesEverybodyAndOutlastsARestart(t *testing.T) {
	openEverything(t)
	a := newApp(t, true)
	owner := a.seedAdmin()
	admin, anna := a.quickMember(owner, "admin2"), a.quickMember(owner, "anna")
	assignRoles(t, owner, admin, createRole(t, owner, "Admins", perm.Administrator))
	chat := a.createChannel(owner, "general", "text")
	link := makeGuestLink(t, owner, map[string]any{"channel_id": chat})
	adminSocket, annaSocket := admin.dialLiveWS(a.origin()), anna.dialLiveWS(a.origin())
	max, me := comeIn(t, a, link.Code, "Max")
	if got := annaSocket.until("guest_arrived"); !strings.Contains(got[len(got)-1], `"name":"Max"`) || !strings.Contains(got[len(got)-1], chat.String()) {
		t.Errorf("a member hears %s", got[len(got)-1])
	}
	var there guest.ChannelGuests
	anna.get("/api/channels/"+chat.String()+"/guests").decode(t, &there)
	if len(there.Guests) != 1 || there.Guests[0].ID != me.ID || there.Guests[0].LinkOwnerID != owner.user.ID {
		t.Errorf("a member reads %+v", there)
	}
	wantStatus(t, "nothing unread", anna.get("/api/channels/"+uuid.NewString()+"/guests"), http.StatusNotFound)
	wantStatus(t, "the guests of no id", anna.get("/api/channels/x/guests"), http.StatusBadRequest)
	w := max.hopIn()

	wantStatus(t, "a member", anna.put("/api/admin/raid/guests", map[string]any{"active": true, "hours": 1}), http.StatusForbidden)
	wantStatus(t, "all out", owner.put("/api/admin/raid/guests", map[string]any{"active": true, "remove_guests": true, "hours": 3}), http.StatusOK)
	w.until(`"ended":"link_closed"`)
	endingScene{a: a, max: max, guest: me.ID, place: place{channel: chat}}.expectOver(w)
	if got := adminSocket.until("guest_pause"); !strings.Contains(got[len(got)-1], `"active":true`) {
		t.Errorf("another administrator hears %s", got[len(got)-1])
	}
	annaSocket.send(events.ClientPing, map[string]any{"t": 4711})
	if got := strings.Join(annaSocket.until("4711"), "\n"); strings.Contains(got, "guest_pause") {
		t.Errorf("a member hears of the pause: %s", got)
	}

	paused := func(when string) {
		t.Helper()
		var out guest.AdminOverview
		admin.get("/api/admin/guests").decode(t, &out)
		if !out.Pause.Active || out.Pause.Until == nil || len(out.Links) != 0 {
			t.Errorf("%s: %+v", when, out)
		}
		wantStatus(t, when+": a new link", owner.post(guestLinks, map[string]any{"channel_id": chat}), http.StatusConflict)
	}
	paused("at once")
	a.comeBack()
	paused("after a restart")
	wantStatus(t, "an end", owner.put("/api/admin/raid/guests", map[string]any{"active": false}), http.StatusOK)
	makeGuestLink(t, owner, map[string]any{"channel_id": chat})
}

func TestALockdownShutsTheDoorForGuestsToo(t *testing.T) {
	openEverything(t)
	a := newApp(t, false)
	owner := a.seedAdmin()
	link := makeGuestLink(t, owner, map[string]any{"channel_id": a.createChannel(owner, "general", "text")})
	wantStatus(t, "lockdown", owner.put("/api/admin/raid/lockdown", map[string]any{"active": true, "hours": 1}), http.StatusOK)
	var answer guest.CheckAnswer
	checkCode(t, a.anon(), link.Code).decode(t, &answer)
	if answer.Valid {
		t.Error("the link opens during a lockdown")
	}
	// Its window offers this as well.
	wantStatus(t, "all out", owner.put("/api/admin/raid/guests", map[string]any{"active": true, "remove_guests": true, "hours": 1}), http.StatusOK)
	if n := a.countRows(`SELECT COUNT(*) FROM guest_links WHERE closed_at IS NULL`); n != 0 {
		t.Errorf("%d links are open", n)
	}
}
