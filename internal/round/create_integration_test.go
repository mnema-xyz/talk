//go:build integration

package round

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

func TestARoundIsAMessageWithARow(t *testing.T) {
	f := newFixture(t)
	in := input(3)
	in.TalkID = &f.talk
	msg, err := f.service().Create(context.Background(), f.asker, f.text, in)
	if err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT COUNT(*) FROM rounds r JOIN messages m ON m.id = r.message_id
		WHERE r.message_id = $1 AND m.content = 'Among Us?' AND r.channel_id = $2 AND r.created_by = $3 AND r.talk_id = $4 AND r.needed = 3`,
		msg.ID, f.text, f.asker.ID, f.talk); n != 1 {
		t.Fatalf("rounds stored: %d", n)
	}
}

func TestARoundAsksForOneToFiftyWithinAWeek(t *testing.T) {
	f := newFixture(t)
	for name, c := range map[string]struct {
		text   string
		needed int
		start  time.Duration
		ok     bool
	}{
		"no text":             {"  ", 3, time.Hour, false},
		"nobody needed":       {"x", 0, time.Hour, false},
		"51 needed":           {"x", 51, time.Hour, false},
		"an hour ago":         {"x", 3, -time.Hour, false},
		"in eight days":       {"x", 3, 8 * 24 * time.Hour, false},
		"a page running late": {"x", 1, -time.Minute, true},
		"a week ahead":        {"x", 50, 7 * 24 * time.Hour, true},
	} {
		user := f.members(1)[0]
		_, err := f.service().Create(context.Background(), user, f.text, Input{Text: c.text, Needed: c.needed, Start: time.Now().Add(c.start)})
		if (err == nil) != c.ok {
			t.Errorf("%s: %v", name, err)
		}
	}
	// A refused round leaves no message behind, and "now" is not in the past.
	if n := f.count(`SELECT COUNT(*) FROM messages`); n != 2 {
		t.Errorf("messages: %d", n)
	}
	if n := f.count(`SELECT COUNT(*) FROM rounds WHERE start_time < created_at - INTERVAL '1 second'`); n != 0 {
		t.Errorf("rounds starting before they were asked: %d", n)
	}
}

func TestOnlyWhereAMessageCanBeSentAndOnlyWithATalkTheAskerMayJoin(t *testing.T) {
	f := newFixture(t)
	forum := f.channel("ideas", core.ChannelTypeForum)
	var dm, call, lobby uuid.UUID
	ctx := context.Background()
	other := f.members(1)[0]
	if err := f.p.QueryRow(ctx, `INSERT INTO channels (name, type) VALUES ('', 'dm') RETURNING id`).Scan(&dm); err != nil {
		t.Fatal(err)
	}
	f.exec(`INSERT INTO dm_members (channel_id, user_id) VALUES ($1, $2), ($1, $3)`, dm, f.asker.ID, other.ID)
	if err := f.p.QueryRow(ctx, `INSERT INTO channels (name, type, dm_id, is_temp) VALUES ('call', 'voice', $1, TRUE) RETURNING id`, dm).Scan(&call); err != nil {
		t.Fatal(err)
	}
	lobby = f.channel("new talk", core.ChannelTypeVoice)
	f.exec(`UPDATE channels SET is_lobby = TRUE WHERE id = $1`, lobby)
	hidden := f.channel("staff", core.ChannelTypeVoice)
	f.exec(`INSERT INTO permission_overwrites (channel_id, role_id, deny) SELECT $1, id, $2 FROM roles WHERE is_everyone`, hidden, int64(perm.ViewChannel))
	closed := f.channel("closed", core.ChannelTypeVoice)
	f.exec(`INSERT INTO permission_overwrites (channel_id, role_id, deny) SELECT $1, id, $2 FROM roles WHERE is_everyone`, closed, int64(perm.Connect))

	for name, channel := range map[string]uuid.UUID{"forum": forum, "direct message": dm, "call": call} {
		if _, err := f.service().Create(ctx, f.asker, channel, input(1)); !errors.Is(err, errPlace) {
			t.Errorf("round in a %s: %v", name, err)
		}
	}
	for name, talk := range map[string]uuid.UUID{"a text channel": f.text, "a call": call, "a lobby": lobby, "a hidden Talk": hidden, "a Talk they cannot join": closed, "nothing": uuid.New()} {
		in := input(1)
		in.TalkID = &talk
		if _, err := f.service().Create(ctx, f.asker, f.text, in); !errors.Is(err, errNoTalk) {
			t.Errorf("round for %s: %v", name, err)
		}
	}
	if _, err := f.service().Create(ctx, f.asker, hidden, input(1)); err == nil {
		t.Error("round in a channel hidden from the asker")
	}
	if n := f.count(`SELECT COUNT(*) FROM rounds`); n != 0 {
		t.Errorf("rounds: %d", n)
	}
}

func TestARoundStartsBeforeItsMessageIsAutoDeleted(t *testing.T) {
	f := newFixture(t)
	off := `UPDATE channels SET auto_delete_hours = NULL`
	for name, c := range map[string]struct {
		set   string
		start time.Duration
		want  error
	}{
		"before the channel deletes it":  {`UPDATE channels SET auto_delete_hours = 24, auto_delete_scope = 'all'`, 23 * time.Hour, nil},
		"after it":                       {`UPDATE channels SET auto_delete_hours = 24, auto_delete_scope = 'all'`, 25 * time.Hour, errGoneFirst},
		"only files are deleted":         {`UPDATE channels SET auto_delete_hours = 24, auto_delete_scope = 'attachments'`, 25 * time.Hour, nil},
		"by the community default":       {`UPDATE instance_settings SET auto_delete_default_hours = 24, auto_delete_default_scope = 'all'`, 25 * time.Hour, errGoneFirst},
		"off here, whatever the default": {`UPDATE channels SET auto_delete_hours = 0, auto_delete_scope = 'all'`, 25 * time.Hour, nil},
	} {
		f.exec(off)
		f.exec(`UPDATE instance_settings SET auto_delete_default_hours = CASE WHEN $1 THEN 24 ELSE 0 END, auto_delete_default_scope = 'all'`, name == "off here, whatever the default")
		f.exec(c.set)
		messages := f.count(`SELECT COUNT(*) FROM messages`)
		_, err := f.service().Create(context.Background(), f.members(1)[0], f.text, Input{Text: "x", Needed: 1, Start: time.Now().Add(c.start)})
		if !errors.Is(err, c.want) {
			t.Errorf("%s: %v, want %v", name, err, c.want)
		}
		if left := f.count(`SELECT COUNT(*) FROM messages`) - messages; (left == 1) != (c.want == nil) {
			t.Errorf("%s: %d messages stored", name, left)
		}
	}
}

func TestSomebodyWhoMayNotSendCannotAsk(t *testing.T) {
	f := newFixture(t)
	f.exec(`INSERT INTO permission_overwrites (channel_id, role_id, deny) SELECT $1, id, $2 FROM roles WHERE is_everyone`, f.text, int64(perm.SendMessages))
	if _, err := f.service().Create(context.Background(), f.asker, f.text, input(1)); err == nil {
		t.Fatal("asked without Send messages")
	}
}

func TestBotsAndGuestsCannotAsk(t *testing.T) {
	f := newFixture(t)
	for name, user := range outsiders(f) {
		if _, err := f.service().Create(context.Background(), user, f.text, input(1)); err == nil {
			t.Errorf("%s asked a round", name)
		}
		if err := requireMember(context.Background(), f.p, user.ID); !errors.Is(err, errMembers) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if n := f.count(`SELECT COUNT(*) FROM rounds`); n != 0 {
		t.Errorf("rounds: %d", n)
	}
}

// outsiders are a bot and a guest of a link to the fixture's Talk.
func outsiders(f *fixture) map[string]*auth.User {
	bot := f.member("robot")
	f.exec(`UPDATE users SET is_bot = TRUE WHERE id = $1`, bot.ID)
	guest := &auth.User{ID: perm.NewGuestID(), Username: "visitor", Role: auth.RoleUser}
	f.exec(`INSERT INTO users (id, username, display_name, password_hash, is_guest) VALUES ($1, 'visitor', 'Visitor', '!guest', TRUE)`, guest.ID)
	var link uuid.UUID
	if err := f.p.QueryRow(context.Background(), `INSERT INTO guest_links (code, scope, channel_id, created_by, max_guests, expires_at)
		VALUES ('abcdefgh', 'talk', $1, $2, 5, NOW() + INTERVAL '1 hour') RETURNING id`, f.talk, f.asker.ID).Scan(&link); err != nil {
		f.t.Fatal(err)
	}
	f.exec(`INSERT INTO guests (user_id, link_id) VALUES ($1, $2)`, guest.ID, link)
	return map[string]*auth.User{"a bot": bot, "a guest": guest}
}

func TestDeletingARoundAndRestartingGivesNothingBack(t *testing.T) {
	f := newFixture(t)
	for range createsPerWindow {
		msg := f.ask(f.asker, f.text, 1)
		f.exec(`DELETE FROM messages WHERE id = $1`, msg)
	}
	if _, err := f.service().Create(context.Background(), f.asker, f.text, input(1)); !errors.Is(err, errTooOften) {
		t.Fatalf("a fourth round after deleting three: %v", err)
	}
	if n := f.count(`SELECT COUNT(*) FROM messages`); n != 0 {
		t.Fatalf("the refused round left %d messages", n)
	}
}

func TestDeletingTheChannelGivesNothingBack(t *testing.T) {
	f := newFixture(t)
	other := f.channel("temporary", core.ChannelTypeText)
	for range createsPerWindow {
		f.ask(f.asker, other, 1)
	}
	f.exec(`DELETE FROM channels WHERE id = $1`, other)
	if _, err := f.service().Create(context.Background(), f.asker, f.text, input(1)); !errors.Is(err, errTooOften) {
		t.Fatalf("a fourth round after deleting the channel: %v", err)
	}
}

func TestAMemberHasThreeOpenRounds(t *testing.T) {
	f := newFixture(t)
	first := f.ask(f.asker, f.text, 1)
	f.ask(f.asker, f.text, 1)
	f.ask(f.asker, f.text, 1)
	f.exec(`UPDATE rounds SET created_at = created_at - INTERVAL '1 hour'`)
	if _, err := f.service().Create(context.Background(), f.asker, f.text, input(1)); !errors.Is(err, errMemberLimit) {
		t.Fatalf("a fourth open round: %v", err)
	}
	// A round that started two hours ago is over.
	f.exec(`UPDATE rounds SET start_time = clock_timestamp() - INTERVAL '2 hours' WHERE message_id = $1`, first)
	f.ask(f.asker, f.text, 1)
}

func TestManyAtOnceStayWithinTheLimits(t *testing.T) {
	f := newFixture(t)
	other := f.channel("more", core.ChannelTypeText)
	where := []uuid.UUID{f.text, other}
	// One member in two channels: their channel rows do not order them.
	together(12, func(i int) error {
		_, err := f.service().Create(context.Background(), f.asker, where[i%2], input(1))
		return err
	})
	if n := f.count(`SELECT COUNT(*) FROM rounds WHERE created_by = $1`, f.asker.ID); n != createsPerWindow {
		t.Errorf("rounds of one member: %d", n)
	}
	// Many members in one channel.
	users := f.members(20)
	together(len(users), func(i int) error {
		_, err := f.service().Create(context.Background(), users[i], other, input(1))
		return err
	})
	if n := f.count(`SELECT COUNT(*) FROM rounds WHERE channel_id = $1`, other); n != openPerChannel {
		t.Errorf("open rounds of one channel: %d", n)
	}
}
