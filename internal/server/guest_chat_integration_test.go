//go:build integration

package server

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/guestchat"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/testutil/racetest"
)

func guestMessages(t *testing.T, c *client) []guestchat.Message {
	t.Helper()
	res := c.get("/api/guest/messages")
	wantStatus(t, "read", res, http.StatusOK)
	var out []guestchat.Message
	res.decode(t, &out)
	return out
}

func texts(msgs []guestchat.Message) string {
	var out []string
	for _, m := range msgs {
		out = append(out, m.Text)
	}
	return strings.Join(out, " | ")
}

func writeAsGuest(t *testing.T, c *client, body map[string]any) guestchat.Message {
	t.Helper()
	res := c.post("/api/guest/messages", body)
	wantStatus(t, "write", res, http.StatusCreated)
	var m guestchat.Message
	res.decode(t, &m)
	return m
}

func postAs(t *testing.T, c *client, ch uuid.UUID, body map[string]any) uuid.UUID {
	t.Helper()
	res := c.post("/api/channels/"+ch.String()+"/messages", body)
	wantStatus(t, "post", res, http.StatusCreated)
	var id uuid.UUID
	res.decodeID(t, &id)
	return id
}

// What was written before the guest came, in a thread or elsewhere must reach
// them on no way: not as a message, a quote, a target of an answer or a file.
func TestAGuestOfAChatReadsWhatIsWrittenFromThenOn(t *testing.T) {
	openEverything(t)
	a := newApp(t, false)
	owner := a.seedAdmin()
	anna := a.quickMember(owner, "anna")
	createRole(t, owner, "Game Masters", 0)
	chat, other := a.createChannel(owner, "general", "text"), a.createChannel(owner, "elsewhere", "text")
	old := postAs(t, owner, chat, map[string]any{"content": "PLANTED old"})
	oldFile := owner.upload("/api/channels/"+chat.String()+"/upload", "file", "old.png", "image/png", pngBytes, nil)
	wantStatus(t, "an old file", oldFile, http.StatusCreated)

	max, me := comeIn(t, a, makeGuestLink(t, owner, map[string]any{"channel_id": chat}).Code, "Max")
	postAs(t, owner, other, map[string]any{"content": "PLANTED elsewhere"})
	hello := postAs(t, anna, chat, map[string]any{"content": "hello @anna, @owner, @Game Masters, @nobody_here and @all"})
	postAs(t, owner, chat, map[string]any{"content": "PLANTED thread", "parent_id": hello})
	postAs(t, owner, chat, map[string]any{"content": "answering", "reply_to_id": old})
	mine := writeAsGuest(t, max, map[string]any{"text": "hi @anna and @nobody_here", "reply_to_id": hello})
	postAs(t, anna, chat, map[string]any{"content": "welcome", "reply_to_id": mine.ID})

	msgs := guestMessages(t, max)
	want := "hello @anna, @member, @member, @member and @all | answering | hi @anna and @nobody_here | welcome"
	if got := texts(msgs); got != want {
		t.Fatalf("the guest reads %q\nwant           %q", got, want)
	}
	if msgs[1].Quote != nil || msgs[1].ForYou {
		t.Errorf("an answer to something older quotes it: %+v", msgs[1].Quote)
	}
	if q := msgs[2].Quote; q == nil || q.ID != hello || strings.Contains(q.Text, "owner") || !msgs[2].Author.IsGuest || msgs[2].Author.ID != me.ID {
		t.Errorf("the guest's own answer: %+v", msgs[2])
	}
	if !msgs[3].ForYou || msgs[3].Author.IsGuest || msgs[3].Author.Name != "anna" {
		t.Errorf("an answer to the guest: %+v", msgs[3])
	}
	body := string(max.get("/api/guest/messages").body)
	for _, hidden := range []string{"PLANTED", "username", "Game Masters", "owner", "reply_count", chat.String()} {
		if strings.Contains(body, hidden) {
			t.Errorf("the answer says %q: %s", hidden, body)
		}
	}

	for name, res := range map[string]response{
		"answering":         max.post("/api/guest/messages", map[string]any{"text": "x", "reply_to_id": old}),
		"changing":          max.put("/api/guest/messages/"+old.String(), map[string]any{"text": "x"}),
		"deleting":          max.delete("/api/guest/messages/" + old.String()),
		"reacting to":       max.post("/api/guest/messages/"+old.String()+"/reactions", map[string]any{"emoji": "👍"}),
		"reading up to":     max.get("/api/guest/messages?before=" + old.String()),
		"a file of the old": max.get("/api/guest/media/" + a.mediaOf(oldFile)),
	} {
		if res.status != http.StatusNotFound || strings.Contains(string(res.body), "PLANTED") {
			t.Errorf("%s something the guest does not see: %d %s, want 404", name, res.status, res.body)
		}
	}
}

// mediaOf is the id of the file in the answer of an upload.
func (a *app) mediaOf(res response) string {
	a.t.Helper()
	var m struct {
		Attachments []struct{ ID uuid.UUID }
	}
	res.decode(a.t, &m)
	if len(m.Attachments) != 1 {
		a.t.Fatalf("no file in %s", res.body)
	}
	return m.Attachments[0].ID.String()
}

func TestAGuestOfAPostReadsAllOfItAndNothingElse(t *testing.T) {
	openEverything(t)
	a := newApp(t, false)
	owner := a.seedAdmin()
	forum := a.createChannel(owner, "travel", "forum")
	post := func(title string) uuid.UUID {
		res := owner.post("/api/channels/"+forum.String()+"/posts", map[string]any{"title": title, "content": "about " + title})
		wantStatus(t, "forum post", res, http.StatusCreated)
		var id uuid.UUID
		res.decodeID(t, &id)
		return id
	}
	rome, secret := post("Rome"), post("Secret")
	postAs(t, owner, forum, map[string]any{"content": "first answer", "parent_id": rome})
	postAs(t, owner, forum, map[string]any{"content": "PLANTED", "parent_id": secret})
	max, me := comeIn(t, a, makeGuestLink(t, owner, map[string]any{"channel_id": forum, "post_id": rome}).Code, "Max")
	if me.Place.Title != "Rome" || me.PostID == nil || *me.PostID != rome {
		t.Fatalf("the place: %+v", me)
	}
	writeAsGuest(t, max, map[string]any{"text": "I come too"})
	if got := texts(guestMessages(t, max)); got != "about Rome | first answer | I come too" {
		t.Fatalf("the guest reads %q", got)
	}
	if n := a.countRows(`SELECT COUNT(*) FROM messages WHERE parent_id = $1 AND content = 'I come too'`, rome); n != 1 {
		t.Error("the answer is not in the post")
	}
	wantStatus(t, "another post", max.get("/api/guest/messages?before="+secret.String()), http.StatusNotFound)
}

func TestAGuestChangesOnlyWhatIsTheirs(t *testing.T) {
	openEverything(t)
	a := newApp(t, false)
	owner := a.seedAdmin()
	chat := a.createChannel(owner, "general", "text")
	max, me := comeIn(t, a, makeGuestLink(t, owner, map[string]any{"channel_id": chat}).Code, "Max")
	theirs := postAs(t, owner, chat, map[string]any{"content": "mine"})
	path := func(id uuid.UUID) string { return "/api/guest/messages/" + id.String() }
	wantStatus(t, "changing somebody else's", max.put(path(theirs), map[string]any{"text": "x"}), http.StatusForbidden)
	wantStatus(t, "deleting somebody else's", max.delete(path(theirs)), http.StatusForbidden)

	m := writeAsGuest(t, max, map[string]any{"text": "helo", "nonce": uuid.NewString()})
	res := max.put(path(m.ID), map[string]any{"text": "hello @owner"})
	wantStatus(t, "changing their own", res, http.StatusOK)
	var changed guestchat.Message
	res.decode(t, &changed)
	if changed.Text != "hello @owner" || !changed.IsEdited {
		t.Fatalf("changed: %+v", changed)
	}
	if n := a.countRows(`SELECT COUNT(*) FROM message_mentions WHERE message_id = $1`, m.ID); n != 0 {
		t.Error("a guest's text mentions somebody")
	}
	res = max.post(path(theirs)+"/reactions", map[string]any{"emoji": "👍"})
	wantStatus(t, "reacting", res, http.StatusOK)
	if want := `{"message_id":"` + theirs.String() + `","reactions":[{"emoji":"👍","count":1,"mine":true}]}`; strings.TrimSpace(string(res.body)) != want {
		t.Errorf("the reaction: %s, want %s", res.body, want)
	}
	for range 9 {
		wantStatus(t, "a few more", max.post(path(theirs)+"/reactions", map[string]any{"emoji": "👍"}), http.StatusOK)
	}
	wantStatus(t, "the eleventh at once", max.post(path(theirs)+"/reactions", map[string]any{"emoji": "👍"}), http.StatusTooManyRequests)
	wantStatus(t, "deleting their own", max.delete(path(m.ID)), http.StatusNoContent)

	writtenBefore := writeAsGuest(t, max, map[string]any{"text": "stays"})

	// The moderators read in the log who it was.
	if n := a.countRows(`SELECT COUNT(*) FROM audit_log WHERE action = 'message.edit' AND target_id = $1`, m.ID.String()); n != 1 {
		t.Errorf("%d audit entries about the change", n)
	}
	wantStatus(t, "timeout", owner.post("/api/admin/users/"+me.ID.String()+"/timeout", map[string]any{"duration_seconds": 3600}), http.StatusOK)
	wantStatus(t, "writing in timeout", max.post("/api/guest/messages", map[string]any{"text": "x"}), http.StatusForbidden)
	theirsToo := path(writtenBefore.ID)
	wantStatus(t, "changing in timeout", max.put(theirsToo, map[string]any{"text": "x"}), http.StatusForbidden)
	wantStatus(t, "still reading", max.get("/api/guest/messages"), http.StatusOK)
}

func TestSlowModeCountsTheGuestsOfALinkAsOne(t *testing.T) {
	openEverything(t)
	a := newApp(t, false)
	owner := a.seedAdmin()
	chat := a.createChannel(owner, "general", "text")
	a.runSQL(`UPDATE channels SET slow_mode_seconds = 60 WHERE id = $1`, chat)
	one, other := makeGuestLink(t, owner, map[string]any{"channel_id": chat}), makeGuestLink(t, owner, map[string]any{"channel_id": chat})
	max, _ := comeIn(t, a, one.Code, "Max")
	mia, _ := comeIn(t, a, one.Code, "Mia")
	ben, _ := comeIn(t, a, other.Code, "Ben")
	writeAsGuest(t, max, map[string]any{"text": "first"})
	res := mia.post("/api/guest/messages", map[string]any{"text": "second"})
	wantStatus(t, "another guest of the link", res, http.StatusTooManyRequests)
	if !strings.Contains(string(res.body), "slow mode") {
		t.Errorf("refused for another reason: %s", res.body)
	}
	writeAsGuest(t, ben, map[string]any{"text": "of another link"})
}

func TestAutomodReadsWhatGuestsWriteAndChange(t *testing.T) {
	openEverything(t)
	a := newApp(t, false)
	owner := a.seedAdmin()
	chat := a.createChannel(owner, "general", "text")
	wantStatus(t, "rule", owner.post("/api/admin/automod/rules", map[string]any{
		"name": "No spam", "kind": "words", "enabled": true, "action": "block", "config": map[string]any{"words": []string{"casino"}},
	}), http.StatusCreated)
	max, _ := comeIn(t, a, makeGuestLink(t, owner, map[string]any{"channel_id": chat}).Code, "Max")
	wantStatus(t, "writing", max.post("/api/guest/messages", map[string]any{"text": "casino"}), http.StatusBadRequest)
	m := writeAsGuest(t, max, map[string]any{"text": "harmless"})
	wantStatus(t, "changing", max.put("/api/guest/messages/"+m.ID.String(), map[string]any{"text": "casino"}), http.StatusBadRequest)
}

func TestAGuestLoadsTheFilesAndPicturesTheySee(t *testing.T) {
	openEverything(t)
	a := newApp(t, false)
	owner := a.seedAdmin()
	anna := a.quickMember(owner, "anna")
	chat, other := a.createChannel(owner, "general", "text"), a.createChannel(owner, "elsewhere", "text")
	picture := func(c *client) string {
		wantStatus(t, "avatar", c.upload(avatarRoute, "avatar", "me.png", "image/png", bannerPNG(t, 8, 8), nil), http.StatusOK)
		var key string
		if err := a.db.QueryRow(t.Context(), `SELECT avatar_s3_key FROM users WHERE id = $1`, c.user.ID).Scan(&key); err != nil {
			t.Fatal(err)
		}
		return "/api/guest/media/" + key
	}
	ownersPicture, annasPicture := picture(owner), picture(anna)
	max, _ := comeIn(t, a, makeGuestLink(t, owner, map[string]any{"channel_id": chat}).Code, "Max")
	file := func(ch uuid.UUID) string {
		res := owner.upload("/api/channels/"+ch.String()+"/upload", "file", "a.png", "image/png", pngBytes, nil)
		wantStatus(t, "upload", res, http.StatusCreated)
		return "/api/guest/media/" + a.mediaOf(res)
	}
	seen, hidden := file(chat), file(other)
	msgs := guestMessages(t, max)
	if len(msgs) != 1 || len(msgs[0].Files) != 1 || msgs[0].Files[0].URL != seen || msgs[0].Author.AvatarURL != ownersPicture {
		t.Fatalf("the message: %+v", msgs)
	}
	for name, tc := range map[string]struct {
		path   string
		status int
	}{
		"a file they see": {seen, 200}, "the picture of who wrote": {ownersPicture, 200},
		"a file elsewhere": {hidden, 404}, "the picture of somebody they do not see": {annasPicture, 404}, "an unknown file": {"/api/guest/media/" + uuid.NewString(), 404},
	} {
		if res := max.get(tc.path); res.status != tc.status {
			t.Errorf("%s: %d, want %d", name, res.status, tc.status)
		}
	}
	wantStatus(t, "over the members' route", max.get(strings.Replace(seen, "/guest", "", 1)), http.StatusUnauthorized)
	postAs(t, anna, chat, map[string]any{"content": "now I wrote too"})
	wantStatus(t, "Anna's picture, now that she is seen", max.get(annasPicture), http.StatusOK)
}

func TestTheRightsOfALinkEndWithIt(t *testing.T) {
	openEverything(t)
	a := newApp(t, false)
	owner := a.seedAdmin()
	chat := a.createChannel(owner, "general", "text")
	l := makeGuestLink(t, owner, map[string]any{"channel_id": chat})
	max, _ := comeIn(t, a, l.Code, "Max")
	setEveryone(t, owner, perm.DefaultEveryone&^perm.SendMessages)
	wantStatus(t, "where nobody may write", max.post("/api/guest/messages", map[string]any{"text": "x"}), http.StatusForbidden)
	setEveryone(t, owner, perm.DefaultEveryone)
	writeAsGuest(t, max, map[string]any{"text": "again"})
	wantStatus(t, "close", owner.delete(guestLinks+"/"+l.ID.String()), http.StatusNoContent)
	for name, res := range map[string]response{
		"reading": max.get("/api/guest/messages"), "writing": max.post("/api/guest/messages", map[string]any{"text": "x"}), "me": max.get("/api/guest/me"),
	} {
		wantStatus(t, name, res, http.StatusUnauthorized)
	}
}

// A name in a guest's text must not tell whether somebody has an account, not
// by the answer, not by an error, and it must not get in anybody's way later.
func TestAGuestCannotFindOutWhoHasAnAccount(t *testing.T) {
	openEverything(t)
	a := newApp(t, false)
	owner := a.seedAdmin()
	a.quickMember(owner, "bob_hidden") // sees the channel, has never written
	chat, forum := a.createChannel(owner, "general", "text"), a.createChannel(owner, "travel", "forum")
	res := owner.post("/api/channels/"+forum.String()+"/posts", map[string]any{"title": "Rome", "content": "about Rome"})
	wantStatus(t, "forum post", res, http.StatusCreated)
	var post uuid.UUID
	res.decodeID(t, &post)
	for name, body := range map[string]map[string]any{"chat": {"channel_id": chat}, "post": {"channel_id": forum, "post_id": post}} {
		t.Run(name, func(t *testing.T) {
			max, _ := comeIn(t, a, makeGuestLink(t, owner, body).Code, "Max")
			// The texts differ only in a name of the same length.
			hidden, nobody := writeAsGuest(t, max, map[string]any{"text": "hi @bob_hidden"}), writeAsGuest(t, max, map[string]any{"text": "hi @bob_nobody"})
			if hidden.Text != "hi @bob_hidden" || nobody.Text != "hi @bob_nobody" {
				t.Fatalf("the answers: %q and %q", hidden.Text, nobody.Text)
			}
			mentions := func(when string) {
				t.Helper()
				if n := a.countRows(`SELECT COUNT(*) FROM message_mentions WHERE message_id = ANY($1)`, []uuid.UUID{hidden.ID, nobody.ID}); n != 0 {
					t.Errorf("%s a guest's text mentions %d members", when, n)
				}
			}
			mentions("once written")
			for _, text := range []string{"now @bob_hidden", "now @bob_nobody"} {
				wantStatus(t, text, max.put("/api/guest/messages/"+hidden.ID.String(), map[string]any{"text": text}), http.StatusOK)
			}
			wantStatus(t, "and back", max.put("/api/guest/messages/"+hidden.ID.String(), map[string]any{"text": "again @bob_hidden"}), http.StatusOK)
			mentions("once changed")
			parent := map[string]any{"content": "ask @bob_hidden or @bob_nobody"}
			ch := chat
			if name == "post" {
				parent["parent_id"], ch = post, forum
			}
			postAs(t, owner, ch, parent)
			mia, _ := comeIn(t, a, makeGuestLink(t, owner, body).Code, "Mia")
			postAs(t, owner, ch, parent)
			for who, c := range map[string]*client{"Max": max, "Mia, who came later": mia} {
				if got := texts(guestMessages(t, c)); !strings.HasSuffix(got, "ask @member or @member") {
					t.Errorf("%s reads %q", who, got)
				}
			}
		})
	}
}

// The quote of a long message is only its start, escaped for Markdown ("@bob\_h"):
// the names have to go before it is cut, wherever the cut falls.
func TestTheQuoteOfALongMessageNamesNobodyTheGuestDoesNotSee(t *testing.T) {
	openEverything(t)
	a := newApp(t, false)
	owner := a.seedAdmin()
	anna := a.quickMember(owner, "anna")
	for _, name := range []string{"bob_hidden", "x_hidden", "_hidden_x"} {
		a.quickMember(owner, name)
	}
	createRole(t, owner, "Hidden_Watch", 0)
	chat, forum := a.createChannel(owner, "general", "text"), a.createChannel(owner, "travel", "forum")
	post := newForumPost(t, owner, forum, "Rome")
	filler := func(n int) string { return strings.Repeat("a", n-1) + " " }
	for place, p := range map[string]struct {
		channel uuid.UUID
		link    map[string]any
		answer  map[string]any
	}{
		"chat": {chat, map[string]any{"channel_id": chat}, map[string]any{}},
		"post": {forum, map[string]any{"channel_id": forum, "post_id": post}, map[string]any{"parent_id": post}},
	} {
		max, _ := comeIn(t, a, makeGuestLink(t, owner, p.link).Code, "Max")
		for _, named := range []string{"@bob_hidden", "@x_hidden", "@_hidden_x", "@Hidden_Watch"} {
			for cut, tc := range map[string]struct{ text, want string }{
				"behind the name":    {filler(100) + named + " " + filler(200), filler(100) + "@member " + strings.Repeat("a", 91) + "…"},
				"in the name":        {filler(196) + named + " " + filler(20), filler(196) + "@me…"},
				"before the name":    {filler(230) + named, strings.Repeat("a", 199) + "…"},
				"nowhere, it is all": {"ask " + named, "ask @member"},
			} {
				body := map[string]any{"content": tc.text}
				answer := map[string]any{"content": "an answer"}
				for k, v := range p.answer {
					body[k], answer[k] = v, v
				}
				answer["reply_to_id"] = postAs(t, owner, p.channel, body)
				postAs(t, anna, p.channel, answer)
				msgs := guestMessages(t, max)
				q := msgs[len(msgs)-1].Quote
				if q == nil || q.Text != tc.want {
					t.Errorf("%s, %s, the cut %s: the guest reads %+v, want %q", place, named, cut, q, tc.want)
				}
			}
		}
	}
}

// While a change of a guest is under way the visit ends: nothing of it is
// stored after that.
func TestNothingOfAGuestIsStoredAfterTheVisit(t *testing.T) {
	openEverything(t)
	for name, tc := range map[string]struct {
		change func(c *client, theirs, others uuid.UUID) response
		left   string
	}{
		"a message": {func(c *client, _, _ uuid.UUID) response {
			return c.post("/api/guest/messages", map[string]any{"text": "too late"})
		}, `SELECT COUNT(*) FROM messages WHERE content = 'too late'`},
		"a change": {func(c *client, theirs, _ uuid.UUID) response {
			return c.put("/api/guest/messages/"+theirs.String(), map[string]any{"text": "too late"})
		}, `SELECT COUNT(*) FROM messages WHERE content = 'too late'`},
		"a reaction": {func(c *client, _, others uuid.UUID) response {
			return c.post("/api/guest/messages/"+others.String()+"/reactions", map[string]any{"emoji": "👍"})
		}, `SELECT COUNT(*) FROM message_reactions`},
	} {
		t.Run(name, func(t *testing.T) {
			a := newApp(t, false)
			owner := a.seedAdmin()
			chat := a.createChannel(owner, "general", "text")
			max, me := comeIn(t, a, makeGuestLink(t, owner, map[string]any{"channel_id": chat}).Code, "Max")
			theirs, others := writeAsGuest(t, max, map[string]any{"text": "mine"}).ID, postAs(t, owner, chat, map[string]any{"content": "hello"})
			// The end of the visit holds the account, as endGuests does, until the
			// change has passed the door and waits for it.
			ctx := t.Context()
			tx, err := a.db.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(context.Background()) }()
			if _, err := tx.Exec(ctx, `SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, me.ID); err != nil {
				t.Fatal(err)
			}
			r := racetest.Together(2, func(i int) error {
				if i == 0 {
					return statusErr(tc.change(max, theirs, others), http.StatusUnauthorized)
				}
				for end := time.Now().Add(20 * time.Second); a.countRows(`SELECT COUNT(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`) == 0; time.Sleep(2 * time.Millisecond) {
					if time.Now().After(end) {
						return errors.New("the change does not wait for the end of the visit")
					}
				}
				if _, err := tx.Exec(ctx, `UPDATE guests SET ended_at = NOW() WHERE user_id = $1`, me.ID); err != nil {
					return err
				}
				return tx.Commit(ctx)
			})
			for _, err := range r.Errs {
				if err != nil {
					t.Error(err)
				}
			}
			if n := a.countRows(tc.left); n != 0 {
				t.Errorf("%d stored after the end", n)
			}
		})
	}
}

func TestALockedPostIsOnlyRead(t *testing.T) {
	openEverything(t)
	a := newApp(t, false)
	owner := a.seedAdmin()
	forum := a.createChannel(owner, "travel", "forum")
	res := owner.post("/api/channels/"+forum.String()+"/posts", map[string]any{"title": "Rome", "content": "about Rome"})
	wantStatus(t, "forum post", res, http.StatusCreated)
	var post uuid.UUID
	res.decodeID(t, &post)
	max, _ := comeIn(t, a, makeGuestLink(t, owner, map[string]any{"channel_id": forum, "post_id": post}).Code, "Max")
	mine := "/api/guest/messages/" + writeAsGuest(t, max, map[string]any{"text": "mine"}).ID.String()
	a.runSQL(`UPDATE messages SET is_locked = TRUE WHERE id = $1`, post)
	wantStatus(t, "writing", max.post("/api/guest/messages", map[string]any{"text": "x"}), http.StatusForbidden)
	wantStatus(t, "changing", max.put(mine, map[string]any{"text": "x"}), http.StatusForbidden)
	wantStatus(t, "reacting", max.post(mine+"/reactions", map[string]any{"emoji": "👍"}), http.StatusForbidden)
	if got := texts(guestMessages(t, max)); got != "about Rome | mine" {
		t.Errorf("the guest reads %q", got)
	}
	wantStatus(t, "deleting", max.delete(mine), http.StatusNoContent)
}

func TestWhatIsNoFileForAGuest(t *testing.T) {
	openEverything(t)
	a := newApp(t, false)
	owner := a.seedAdmin()
	chat := a.createChannel(owner, "general", "text")
	max, me := comeIn(t, a, makeGuestLink(t, owner, map[string]any{"channel_id": chat}).Code, "Max")
	res := owner.upload("/api/channels/"+chat.String()+"/upload", "file", "a.png", "image/png", pngBytes, nil)
	wantStatus(t, "upload", res, http.StatusCreated)
	file := a.mediaOf(res)
	wantStatus(t, "control: the file", max.get("/api/guest/media/"+file), http.StatusOK)
	a.runSQL(`UPDATE media SET is_deleted = TRUE WHERE id = $1`, file)
	wantStatus(t, "a file that was removed", max.get("/api/guest/media/"+file), http.StatusNotFound)
	if files := guestMessages(t, max)[0].Files; len(files) != 0 {
		t.Errorf("it is still listed: %+v", files)
	}
	// Guests have no pictures. Should a row ever say so, nobody is shown one.
	wantStatus(t, "avatar", owner.upload(avatarRoute, "avatar", "me.png", "image/png", bannerPNG(t, 8, 8), nil), http.StatusOK)
	a.runSQL(`UPDATE users SET avatar_s3_key = (SELECT avatar_s3_key FROM users WHERE id = $2) WHERE id = $1`, me.ID, owner.user.ID)
	a.runSQL(`UPDATE users SET avatar_s3_key = NULL WHERE id = $1`, owner.user.ID)
	writeAsGuest(t, max, map[string]any{"text": "hi"})
	var key string
	if err := a.db.QueryRow(t.Context(), `SELECT avatar_s3_key FROM users WHERE id = $1`, me.ID).Scan(&key); err != nil {
		t.Fatal(err)
	}
	wantStatus(t, "the picture of a guest", max.get("/api/guest/media/"+key), http.StatusNotFound)
}
