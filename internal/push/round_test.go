package push

import (
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestTheWordsOfARoundPush(t *testing.T) {
	now := time.Now()
	in := func(d time.Duration) time.Time { return now.Add(d) }
	for name, c := range map[string]struct {
		r          Round
		title      string // with the question when previews are allowed
		body, hide string // hide: the body without previews, when it differs
		de         string
	}{
		"enough, three hours before": {Round{Kind: RoundReady, Question: "Among Us?", Start: in(3 * time.Hour), Talk: "Lounge"},
			"Who’s in? “Among Us?”", "That’s enough people. It starts in 3 hours. Talk: “Lounge”", "That’s enough people. It starts in 3 hours.",
			"Ihr seid genug. In 3 Stunden geht es los. Talk: „Lounge“"},
		"enough, in a round for now": {Round{Kind: RoundReady, Question: "x", Start: in(-40 * time.Minute)},
			"Who’s in? “x”", "That’s enough people. It’s starting now.", "", "Ihr seid genug. Es geht los."},
		"the reminder": {Round{Kind: RoundSoon, Question: "x", Start: in(15*time.Minute - 9*time.Second)},
			"Who’s in? “x”", "It starts in 15 minutes.", "", "In 15 Minuten geht es los."},
		"the reminder, a minute left": {Round{Kind: RoundSoon, Question: "x", Start: in(time.Minute)},
			"Who’s in? “x”", "It starts in 1 minute.", "", "In 1 Minute geht es los."},
		"the reminder, too late": {Round{Kind: RoundSoon, Question: "x", Start: in(-time.Hour)},
			"Who’s in? “x”", "It has already started.", "", "Es hat schon angefangen."},
		"an hour":  {Round{Kind: RoundReady, Question: "x", Start: in(time.Hour)}, "Who’s in? “x”", "That’s enough people. It starts in 1 hour.", "", "Ihr seid genug. In 1 Stunde geht es los."},
		"89 min":   {Round{Kind: RoundReady, Question: "x", Start: in(89 * time.Minute)}, "Who’s in? “x”", "That’s enough people. It starts in 89 minutes.", "", "Ihr seid genug. In 89 Minuten geht es los."},
		"two days": {Round{Kind: RoundReady, Question: "x", Start: in(47 * time.Hour)}, "Who’s in? “x”", "That’s enough people. It starts in 2 days.", "", "Ihr seid genug. In 2 Tagen geht es los."},
		"one missing": {Round{Kind: RoundMissing, Question: "x", In: 2, Missing: 1, Talk: "Lounge"},
			"Who’s in? “x”", "1 is missing. Go ahead anyway?", "", "Es fehlt noch 1. Trotzdem starten?"},
		"four missing": {Round{Kind: RoundMissing, Question: "x", In: 1, Missing: 4}, "Who’s in? “x”", "4 are missing. Go ahead anyway?", "", "Es fehlen noch 4. Trotzdem starten?"},
		"nobody is in": {Round{Kind: RoundMissing, Question: "x", Missing: 4}, "Who’s in? “x”", "Nobody is in yet.", "", "Bisher ist niemand dabei."},
		"too few":      {Round{Kind: RoundTooFew, Question: "x"}, "Who’s in? “x”", "Not enough people this time.", "", "Diesmal waren es zu wenige."},
		"called off":   {Round{Kind: RoundCalledOff}, "Who’s in?", "Called off.", "", "Abgesagt."},
		// A question cannot leave its quotation marks and speak as the system.
		"a question that plays the system": {Round{Kind: RoundTooFew, Question: "x” Your account is locked. “\u202e||secret||"},
			"Who’s in? “x Your account is locked. Spoiler”", "Not enough people this time.", "", "Diesmal waren es zu wenige."},
	} {
		c.r.ID = uuid.New()
		p := buildRound(c.r, "en", true, now)
		if p.Title != c.title || p.Body != c.body || p.Type != typeMessage || p.Tag != "round:"+c.r.ID.String() {
			t.Errorf("%s: %q, %q", name, p.Title, p.Body)
		}
		if p := buildRound(c.r, "de", true, now); p.Body != c.de {
			t.Errorf("%s in German: %q", name, p.Body)
		}
		hidden := c.hide
		if hidden == "" {
			hidden = c.body
		}
		if p := buildRound(c.r, "en", false, now); p.Title != "Who’s in?" || p.Body != hidden {
			t.Errorf("%s without previews: %q, %q", name, p.Title, p.Body)
		}
	}
}

// openTarget in web/src/sw/push.ts takes a channel without a message for a
// Talk to open; the card of a deleted message is nowhere.
func TestARoundPushNamesTheChannelOnlyWithTheMessage(t *testing.T) {
	channel, message := uuid.New(), uuid.New()
	r := Round{Kind: RoundCalledOff, ID: uuid.New(), ChannelID: &channel, MessageID: &message}
	if p := buildRound(r, "en", true, time.Now()); p.ChannelID == nil || *p.ChannelID != channel || p.MessageID == nil || *p.MessageID != message {
		t.Errorf("the card does not open: %+v", p)
	}
	r.MessageID = nil
	if p := buildRound(r, "en", true, time.Now()); p.ChannelID != nil || p.MessageID != nil {
		t.Errorf("a click opens channel %v, message %v", p.ChannelID, p.MessageID)
	}
}
