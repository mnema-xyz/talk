//go:build integration

package guest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/testutil/stmtcount"
)

// open makes a link with room for n guests.
func (w *world) open(ch uuid.UUID, n int) *Link {
	w.t.Helper()
	return w.make(w.owner, MakeRequest{ChannelID: ch, MaxGuests: &n})
}

// enter lets somebody in from an address.
func (w *world) enter(l *Link, name, address string) (uuid.UUID, error) {
	id, _, err := w.api.enter(context.Background(), entryAt(l, name, address))
	return id, err
}

func entryAt(l *Link, name, address string) entry {
	return entry{ticket: ticket{link: l.ID, channel: l.ChannelID}, name: name, address: address}
}

func (w *world) let(l *Link, name, address string) uuid.UUID {
	w.t.Helper()
	id, err := w.enter(l, name, address)
	if err != nil {
		w.t.Fatalf("%s from %s: %v", name, address, err)
	}
	return id
}

func (w *world) nameOf(id uuid.UUID) string {
	w.t.Helper()
	var name string
	if err := w.p.QueryRow(context.Background(), `SELECT display_name FROM users WHERE id = $1`, id).Scan(&name); err != nil {
		w.t.Fatal(err)
	}
	return name
}

func (w *world) answer(code string) string {
	w.t.Helper()
	out, err := w.api.check(context.Background(), code)
	if err != nil {
		w.t.Fatal(err)
	}
	if out.Ticket != "" {
		out.Ticket = "T"
	}
	b, err := json.Marshal(out)
	if err != nil {
		w.t.Fatal(err)
	}
	return string(b)
}

// Whatever keeps a code from working, the answer is the same, and it takes the
// same questions to the database as a right one.
func TestEveryRefusedCodeAnswersAlike(t *testing.T) {
	w := newWorld(t)
	pool, counter := stmtcount.Pool(t, w.p.Pool)
	counted := &db.Pool{Pool: pool}
	w.api.DB = counted
	right := w.open(w.chat, 5)
	if got, want := w.answer(right.Code), `{"valid":true,"place":{"scope":"chat","name":"general"},"state":"open","ticket":"T"}`; got != want {
		t.Fatalf("a right code: %s, want %s", got, want)
	}
	counter.Reset()
	w.answer(right.Code)
	want := counter.Count()

	byLosing := w.make(w.member, MakeRequest{ChannelID: w.chat})
	for name, tc := range map[string]struct{ code, change, back string }{
		"unknown": {"aaaaaaaa", `SELECT 1`, `SELECT 1`},
		"empty":   {"", `SELECT 1`, `SELECT 1`},
		"no code": {"'; DROP TABLE users", `SELECT 1`, `SELECT 1`},
		"closed":  {right.Code, `UPDATE guest_links SET closed_at = NOW()`, `UPDATE guest_links SET closed_at = NULL`},
		"run out": {right.Code, `UPDATE guest_links SET created_at = created_at - INTERVAL '1 day', expires_at = expires_at - INTERVAL '1 day'`,
			`UPDATE guest_links SET created_at = created_at + INTERVAL '1 day', expires_at = expires_at + INTERVAL '1 day'`},
		"paused":       {right.Code, `UPDATE instance_settings SET guest_pause_until = NOW() + INTERVAL '1 hour'`, `UPDATE instance_settings SET guest_pause_until = NULL`},
		"locked down":  {right.Code, `UPDATE instance_settings SET lockdown = TRUE`, `UPDATE instance_settings SET lockdown = FALSE`},
		"switched off": {right.Code, `UPDATE instance_settings SET guest_links_enabled = FALSE`, `UPDATE instance_settings SET guest_links_enabled = TRUE`},
		"its maker is banned": {byLosing.Code, `UPDATE users SET banned_at = NOW() WHERE username = 'anna'`,
			`UPDATE users SET banned_at = NULL WHERE username = 'anna'`},
	} {
		w.exec(tc.change)
		w.api.Perms.Invalidate()
		w.answer("aaaaaaaa") // reads the permissions again
		counter.Reset()
		if got := w.answer(tc.code); got != `{"valid":false}` {
			t.Errorf("%s: %s", name, got)
		}
		if n := counter.Count(); n != want {
			t.Errorf("%s: %d questions to the database, a right code takes %d", name, n, want)
		}
		w.exec(tc.back)
		w.api.Perms.Invalidate()
	}
}

func TestALinkThatAsksTellsNeitherNameNorNumber(t *testing.T) {
	w := newWorld(t)
	w.exec(`UPDATE instance_settings SET rules_text = 'Be kind.', rules_version = 3`)
	w.hide(w.talk)
	l := w.open(w.talk, 5)
	if got, want := w.answer(l.Code), `{"valid":true,"ask":true,"rules":{"version":3,"text":"Be kind."},"ticket":"T"}`; got != want {
		t.Fatalf("got %s, want %s", got, want)
	}
	_, _, err := w.api.enter(context.Background(), entry{ticket: ticket{link: l.ID, channel: l.ChannelID}, name: "Max", rules: 3, address: "a"})
	if !errors.Is(err, errAsk) {
		t.Fatalf("coming in without a yes: %v", err)
	}
	if n := w.count(`SELECT COUNT(*) FROM guests`); n != 0 {
		t.Fatal("somebody came in through a link that asks")
	}
}

func TestTheAnswerSaysWhetherThereIsRoomAndHowManyAreInTheTalk(t *testing.T) {
	w := newWorld(t)
	l := w.open(w.talk, 1)
	state := func(want string) {
		t.Helper()
		if got := w.answer(l.Code); got != want {
			t.Errorf("got %s, want %s", got, want)
		}
	}
	state(`{"valid":true,"place":{"scope":"talk","name":"lounge"},"state":"open","people":1,"ticket":"T"}`)
	max := w.let(l, "Max", "a")
	state(`{"valid":true,"place":{"scope":"talk","name":"lounge"},"state":"full","people":1,"ticket":"T"}`)
	w.exec(`UPDATE guests SET ended_at = NOW()`)
	w.exec(`UPDATE channels SET user_limit = 1 WHERE id = $1`, w.talk)
	state(`{"valid":true,"place":{"scope":"talk","name":"lounge"},"state":"full","people":1,"ticket":"T"}`)
	w.rooms.in[w.talk] = nil
	state(`{"valid":true,"place":{"scope":"talk","name":"lounge"},"state":"empty","people":0,"ticket":"T"}`)
	w.exec(`UPDATE guests SET ended_at = NULL`)
	w.api.Perms.Invalidate()
	w.rooms.in[w.talk] = []uuid.UUID{max}
	state(`{"valid":true,"place":{"scope":"talk","name":"lounge"},"state":"empty","people":1,"ticket":"T"}`)
	post := w.make(w.owner, MakeRequest{ChannelID: w.forum, PostID: &w.post})
	if got, want := w.answer(post.Code), `{"valid":true,"place":{"scope":"post","name":"travel","title":"Trip to Rome"},"state":"open","ticket":"T"}`; got != want {
		t.Errorf("a post: %s, want %s", got, want)
	}
}

func TestWhoComesInIsAGuestOfThatLinkWithoutAPassword(t *testing.T) {
	w := newWorld(t)
	l := w.open(w.talk, 5)
	max := w.let(l, "Max", "192.0.2.7")
	if !perm.WasGuest(max) || !w.inside(max) {
		t.Fatal("the guest is not there")
	}
	if n := w.count(`SELECT COUNT(*) FROM users u JOIN guests g ON g.user_id = u.id WHERE u.id = $1 AND is_guest AND password_hash = '!guest'
		AND username ~ '^guest-[0-9a-f]{12}$' AND link_id = $2 AND ended_at IS NULL AND octet_length(net_tag) = 16
		AND entered_at BETWEEN NOW() - INTERVAL '1 minute' AND clock_timestamp()`, max, l.ID); n != 1 {
		t.Error("the stored guest is not what a guest is")
	}
	if a, b := w.api.netTag("192.0.2.7", l.ID), w.api.netTag("192.0.2.7", uuid.New()); string(a) == string(b) {
		t.Error("the address looks the same through two links")
	}
}

// A number behind the name tells that somebody at the place is called so, and
// it must tell about nobody else.
func TestANameGetsANumberOnlyForPeopleTheGuestSees(t *testing.T) {
	w := newWorld(t)
	other := w.user("carl", "user")
	w.exec(`INSERT INTO messages (channel_id, user_id, content) VALUES ($1, $2, 'before anybody came')`, w.chat, other)
	w.exec(`INSERT INTO messages (channel_id, user_id, parent_id, content) VALUES ($1, $2, $3, 'me!')`, w.forum, other, w.post)
	talk, chat, post := w.open(w.talk, 9), w.open(w.chat, 9), w.make(w.owner, MakeRequest{ChannelID: w.forum, PostID: &w.post})
	for _, tc := range []struct {
		why        string
		link       *Link
		name, want string
	}{
		{"in the Talk", talk, "Anna", "Anna 2"},
		{"a member elsewhere", talk, "Carl", "Carl"},
		{"the guest before", talk, "carl", "carl 2"},
		{"of another place", chat, "Carl", "Carl"},
		{"wrote before, which the guest does not see", chat, "owner", "owner"},
		{"wrote in the post", post, "Carl", "Carl 2"},
	} {
		if got := w.nameOf(w.let(tc.link, tc.name, tc.why)); got != tc.want {
			t.Errorf("%s: %q, want %q", tc.why, got, tc.want)
		}
	}
}

// Between the look at the code and the door everything may change.
func TestTheDoorAsksEverythingAgain(t *testing.T) {
	for name, tc := range map[string]struct {
		change string
		status int
	}{
		"nothing changed": {`SELECT 1`, 0},
		"closed":          {`UPDATE guest_links SET closed_at = NOW()`, 404},
		"run out":         {`UPDATE guest_links SET created_at = NOW() - INTERVAL '5 hours', expires_at = NOW() - INTERVAL '1 hour'`, 404},
		"channel gone":    {`DELETE FROM channels WHERE name = 'lounge'`, 404},
		"hidden":          {fmt.Sprintf(`INSERT INTO permission_overwrites (channel_id, role_id, deny) SELECT c.id, r.id, %d FROM channels c, roles r WHERE c.name = 'lounge' AND r.is_everyone`, int64(perm.ViewChannel)), 404},
		"maker banned":    {`UPDATE users SET banned_at = NOW() WHERE username = 'anna'`, 404},
		"paused":          {`UPDATE instance_settings SET guest_pause_until = NOW() + INTERVAL '1 hour'`, 409},
		"lockdown":        {`UPDATE instance_settings SET lockdown = TRUE`, 409},
		"switched off":    {`UPDATE instance_settings SET guest_links_enabled = FALSE`, 404},
		"new rules":       {`UPDATE instance_settings SET rules_text = 'x', rules_version = 9; UPDATE users SET rules_accepted_version = 9`, 409},
		"Talk full":       {`UPDATE channels SET user_limit = 1 WHERE name = 'lounge'`, 409},
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			l := w.make(w.member, MakeRequest{ChannelID: w.talk})
			w.exec(tc.change)
			w.api.Perms.Invalidate()
			_, err := w.enter(l, "Max", "a")
			w.want(name, err, tc.status)
			want := 0
			if tc.status == 0 {
				want = 1
			}
			if n := w.count(`SELECT COUNT(*) FROM users WHERE is_guest`); n != want {
				t.Fatalf("%d guests are stored, want %d", n, want)
			}
		})
	}
}

func TestAGuestIsNeverAloneInATalk(t *testing.T) {
	w := newWorld(t)
	l := w.open(w.talk, 5)
	max := w.let(l, "Max", "a")
	for name, in := range map[string][]uuid.UUID{"nobody": nil, "only a guest": {max}} {
		w.rooms.in[w.talk] = in
		_, err := w.enter(l, "Mia", "b")
		w.want(name, err, 409)
	}
}

func TestHowManyComeInFromOneAddressThroughOneLink(t *testing.T) {
	w := newWorld(t)
	l, other := w.open(w.chat, 10), w.open(w.talk, 10)
	first := w.let(l, "Max", "a")
	w.let(l, "Max", "a")
	w.let(l, "Max", "a")
	_, err := w.enter(l, "Max", "a")
	w.want("the fourth at once", err, 409)
	w.let(l, "Max", "b")
	w.let(other, "Max", "a")
	for range 7 {
		if err := w.api.endVisit(context.Background(), first); err != nil {
			t.Fatal(err)
		}
		first = w.let(l, "Max", "a")
	}
	if err := w.api.endVisit(context.Background(), first); err != nil {
		t.Fatal(err)
	}
	_, err = w.enter(l, "Max", "a")
	w.want("the eleventh in an hour", err, 429)
	w.exec(`UPDATE guests SET entered_at = entered_at - INTERVAL '1 hour'`)
	w.let(l, "Max", "a")
}

// Coming and going must not go on for ever, whatever the links and addresses.
func TestHowManyNewGuestsALinkAndAPlaceTake(t *testing.T) {
	w := newWorld(t)
	come := func(l *Link, i int) error {
		id, err := w.enter(l, "Max", fmt.Sprint(l.ID, i))
		if err == nil {
			err = w.api.endVisit(context.Background(), id)
		}
		return err
	}
	links := []*Link{w.open(w.chat, 10), w.open(w.chat, 10), w.open(w.chat, 10)}
	for i := range newPerLink {
		w.want("a guest", come(links[0], i), 0)
	}
	w.want("the 21st through one link", come(links[0], 99), 429)
	for i := range newPerPlace - newPerLink {
		w.want("through others", come(links[1+i%2], i), 0)
	}
	w.want("the 31st at one place", come(links[2], 99), 429)
	w.want("at another place", come(w.open(w.talk, 10), 0), 0)
	w.exec(`UPDATE guests SET entered_at = entered_at - INTERVAL '10 minutes'`)
	w.want("ten minutes later", come(links[2], 100), 0)
}

func TestWhoWasLongestAwayGivesUpTheirPlace(t *testing.T) {
	w := newWorld(t)
	w.api.started = time.Now().Add(-time.Hour)
	l := w.open(w.chat, 2)
	max, mia := w.let(l, "Max", "a"), w.let(l, "Mia", "b")
	away := func(id uuid.UUID, minutes int) {
		w.exec(`UPDATE guests SET last_seen_at = NOW() - make_interval(mins => $2) WHERE user_id = $1`, id, minutes)
	}
	away(max, 1)
	_, err := w.enter(l, "Ben", "c")
	w.want("somebody away for a minute", err, 409)
	away(max, 3)
	away(mia, 5)
	ben := w.let(l, "Ben", "c")
	if w.inside(mia) || !w.inside(max) || !w.inside(ben) || w.gone.waitFor(mia) != 1 {
		t.Fatalf("inside: Mia %v, Max %v, Ben %v", w.inside(mia), w.inside(max), w.inside(ben))
	}
	// After a restart nobody has been away yet: the server did not look.
	w.api.started = time.Now()
	_, err = w.enter(l, "Eva", "d")
	w.want("right after a restart", err, 409)
}

func TestTheTenthPlaceCountsOverAllLinks(t *testing.T) {
	w := newWorld(t)
	links := []*Link{w.open(w.chat, 10), w.open(w.chat, 10)}
	for i := range maxAtPlace {
		w.let(links[i%2], "Max", fmt.Sprint(i))
	}
	_, err := w.enter(links[0], "Max", "x")
	w.want("the eleventh", err, 409)
	w.let(w.open(w.talk, 10), "Max", "x")
}

func TestComingInAgainEndsTheVisitBefore(t *testing.T) {
	w := newWorld(t)
	first, second := w.open(w.chat, 5), w.open(w.talk, 5)
	max := w.let(first, "Max", "a")
	id, _, err := w.api.enter(context.Background(), entry{ticket: ticket{link: second.ID, channel: second.ChannelID}, name: "Max", address: "a", before: max})
	if err != nil || w.inside(max) || !w.inside(id) {
		t.Fatalf("%v, first %v, second %v", err, w.inside(max), w.inside(id))
	}
	// An entry that fails leaves the visit alone.
	w.exec(`UPDATE guest_links SET closed_at = NOW() WHERE id = $1`, first.ID)
	_, _, err = w.api.enter(context.Background(), entry{ticket: ticket{link: first.ID, channel: first.ChannelID}, name: "Max", address: "a", before: id})
	w.want("a link that is closed", err, 404)
	if !w.inside(id) {
		t.Fatal("the visit ended although nothing took its place")
	}
}

func TestACredentialOfTheRelayLivesAsLongAsTheVisit(t *testing.T) {
	w := newWorld(t)
	alive := func(id uuid.UUID, version int) bool {
		t.Helper()
		ok, err := w.api.RelayAlive(context.Background(), id, version)
		if err != nil {
			t.Fatal(err)
		}
		return ok
	}
	l := w.open(w.talk, 5)
	max, mia := w.let(l, "Max", "a"), w.let(l, "Mia", "b")
	if !alive(max, 0) || alive(max, 1) || alive(w.member.ID, 0) || alive(uuid.New(), 0) {
		t.Fatal("not exactly the guest with their token version is alive")
	}
	w.exec(`UPDATE users SET banned_at = NOW() WHERE id = $1`, mia)
	if err := w.api.endVisit(context.Background(), max); err != nil || alive(max, 0) || alive(max, 1) || alive(mia, 0) {
		t.Fatalf("after the end of one visit and a ban: %v", err)
	}
}
