//go:build integration

package server

import (
	"net/http"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/bot"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/slash"
)

func runWhosin(c *client, ch uuid.UUID, options map[string]any) response {
	return c.post("/api/channels/"+ch.String()+"/interactions", map[string]any{"command_id": slash.ID("whosin"), "options": options})
}

func offersWhosin(t *testing.T, c *client, ch uuid.UUID) bool {
	t.Helper()
	return slices.ContainsFunc(pollCommands(t, c, ch), func(cmd bot.ChannelCommand) bool { return cmd.Builtin && cmd.Name == "whosin" })
}

func latestMessage(t *testing.T, c *client, ch uuid.UUID) core.Message {
	t.Helper()
	var msgs []core.Message
	res := c.get("/api/channels/" + ch.String() + "/messages")
	wantStatus(t, "messages", res, http.StatusOK)
	res.decode(t, &msgs)
	if len(msgs) == 0 {
		t.Fatal("the channel has no messages")
	}
	return msgs[len(msgs)-1]
}

// hide takes the channel from everybody but the Owner, or gives it back.
func hide(t *testing.T, owner *client, ch uuid.UUID, hidden bool) {
	t.Helper()
	var deny perm.Set
	if hidden {
		deny = perm.ViewChannel
	}
	wantStatus(t, "overwrites", putOverwrites(owner, "channels", ch, overwrite("role", everyoneID(t, owner), 0, deny)), http.StatusNoContent)
}

func TestWhosinAsksLikeTheForm(t *testing.T) {
	f := newRoundFixture(t, false)
	lounge := f.a.createChannel(f.owner, "lounge", "voice")
	secret := f.a.createChannel(f.owner, "secret", "voice")
	hide(t, f.owner, secret, true)

	res := runWhosin(f.alice, f.ch, map[string]any{"text": " Among Us? ", "start": "1h", "needed": 2, "talk": lounge})
	wantStatus(t, "ask", res, http.StatusOK)
	var done slash.Result
	res.decode(t, &done)
	m := latestMessage(t, f.bob, f.ch)
	if done.MessageID == nil || m.ID != *done.MessageID || m.Content != "Among Us?" || m.Round == nil {
		t.Fatalf("asked: %s, the channel has %+v", res.body, m)
	}
	if r, ahead := m.Round, time.Until(m.Round.StartTime); r.Needed != 2 || r.TalkID == nil || *r.TalkID != lounge || ahead < 58*time.Minute || ahead > time.Hour {
		t.Errorf("the round: %+v, starts in %s", r, ahead)
	}

	wantStatus(t, "with the text alone", runWhosin(f.alice, f.ch, map[string]any{"text": "Chess?"}), http.StatusOK)
	if r := latestMessage(t, f.bob, f.ch).Round; r == nil || r.Needed != 3 || r.TalkID != nil || time.Until(r.StartTime) > time.Second {
		t.Errorf("without options: %+v", r)
	}
	for what, options := range map[string]map[string]any{
		"without a text":        {"start": "now"},
		"nobody needed":         {"text": "x", "needed": 0},
		"51 needed":             {"text": "x", "needed": 51},
		"more than an int32":    {"text": "x", "needed": int64(1)<<32 + 1},
		"a start of their own":  {"text": "x", "start": "21:00"},
		"a Talk hidden from me": {"text": "x", "talk": secret},
	} {
		if got := runWhosin(f.bob, f.ch, options); got.status != http.StatusBadRequest && got.status != http.StatusNotFound {
			t.Errorf("%s: %d %s", what, got.status, got.body)
		}
	}
}

// A page from before rounds reads every 409 of a command as "the bot is not connected".
func TestWhosinDoesNotAnswerItsLimitsLikeABotThatIsAway(t *testing.T) {
	f := newRoundFixture(t, false)
	for _, what := range []string{"one", "two", "three"} {
		wantStatus(t, what, runWhosin(f.alice, f.ch, map[string]any{"text": what, "start": "3h"}), http.StatusOK)
	}
	// Past the ten minutes, so that the three open ones are what holds.
	if _, err := f.a.db.Exec(t.Context(), `UPDATE rounds SET created_at = created_at - INTERVAL '1 hour'`); err != nil {
		t.Fatal(err)
	}
	got := runWhosin(f.alice, f.ch, map[string]any{"text": "four"})
	if got.status != http.StatusBadRequest || !strings.Contains(string(got.body), "you have 3 open rounds already") {
		t.Errorf("a fourth open round: %d %s", got.status, got.body)
	}
}

func TestWhosinIsListedWhereARoundCanBeAsked(t *testing.T) {
	f := newRoundFixture(t, false)
	if !offersWhosin(t, f.alice, f.ch) {
		t.Error("a text channel, and the menu lacks /whosin")
	}
	if offersWhosin(t, f.alice, f.alice.mustDM(t, f.bob).ID) {
		t.Error("a conversation takes no round, and its menu lists /whosin")
	}
}

// The notice leads to the message as long as that is there and the member may see it.
func TestARoundNoticeLeadsToItsMessage(t *testing.T) {
	f := newRoundFixture(t, false)
	m := askRound(t, f.alice, f.ch, "Among Us?", map[string]any{"needed": 1})
	roundOf(t, "bob is in", sayIn(f.bob, m, true))
	leads := func(what string, want bool) {
		t.Helper()
		got := noticesOf(t, f.bob).Items
		if len(got) == 0 {
			t.Fatalf("%s: no notice", what)
		}
		for _, n := range got {
			if (n.MessageID != nil) != want || (n.ChannelID != nil) != want || (want && (*n.MessageID != m.ID || *n.ChannelID != f.ch)) {
				t.Errorf("%s: %+v", what, n)
			}
		}
	}
	leads("while it is there", true)
	hide(t, f.owner, f.ch, true)
	leads("in a channel hidden since", false)
	hide(t, f.owner, f.ch, false)
	leads("seen again", true)
	wantStatus(t, "delete", f.alice.delete("/api/channels/"+f.ch.String()+"/messages/"+m.ID.String()), http.StatusNoContent)
	leads("after the message was deleted", false)
}

// The "/" menu shows so many and no more: a member without special permissions
// is offered every one of the built-ins that are for everybody.
func TestTheMenuHasRoomForEveryCommandOfAMember(t *testing.T) {
	source, err := os.ReadFile("../../web/src/chat/lib/slashCommands.ts")
	if err != nil {
		t.Fatal(err)
	}
	found := regexp.MustCompile(`const MAX_SUGGESTIONS = (\d+)`).FindSubmatch(source)
	if found == nil {
		t.Fatal("MAX_SUGGESTIONS is not where this test looks for it")
	}
	room, _ := strconv.Atoi(string(found[1]))
	f := newRoundFixture(t, false)
	if offered := pollCommands(t, f.alice, f.ch); len(offered) > room {
		t.Errorf("a member is offered %d commands, the menu shows %d", len(offered), room)
	}
}
