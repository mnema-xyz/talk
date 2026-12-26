//go:build integration

package guest

import (
	"bytes"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

func TestALinkIsStoredAsAskedWithTheTimesOfTheDatabase(t *testing.T) {
	w := newWorld(t)
	hours, guests := 24, 3
	l := w.make(w.member, MakeRequest{ChannelID: w.forum, PostID: &w.post, Hours: &hours, MaxGuests: &guests, Ask: true})
	if l.Scope != perm.GuestPost || *l.PostID != w.post || l.CreatedBy != w.member.ID || !l.Works || l.Hidden || !codeForm.MatchString(l.Code) {
		t.Fatalf("the answer: %+v", l)
	}
	if n := w.count(`SELECT COUNT(*) FROM guest_links WHERE id = $1 AND code = $2 AND scope = 'post' AND channel_id = $3 AND post_id = $4
		AND created_by = $5 AND max_guests = 3 AND ask AND NOT hidden AND closed_at IS NULL AND expires_at = created_at + INTERVAL '24 hours'`,
		l.ID, l.Code, w.forum, w.post, w.member.ID); n != 1 {
		t.Fatal("the stored link is not what was asked for")
	}
	if d := l.ExpiresAt.Sub(l.CreatedAt); d != 24*time.Hour {
		t.Errorf("it lasts %v", d)
	}
	if l := w.make(w.member, MakeRequest{ChannelID: w.talk}); l.Scope != perm.GuestTalk || l.PostID != nil || l.MaxGuests != 10 || l.Ask || l.ExpiresAt.Sub(l.CreatedAt) != 4*time.Hour {
		t.Errorf("defaults: %+v", l)
	}
}

func TestALinkToAHiddenChannelAlwaysAsks(t *testing.T) {
	w := newWorld(t)
	w.hide(w.chat)
	_, err := w.api.makeLink(as(w.member), w.member, MakeRequest{ChannelID: w.chat})
	w.want("a member who does not see it", err, 404)
	if l := w.make(w.owner, MakeRequest{ChannelID: w.chat}); !l.Hidden || !l.Ask {
		t.Fatalf("the Owner's link: %+v", l)
	}
}

// Only the server says that a link is for a hidden channel. The link of somebody
// who could share it hidden must not outlast the hiding when it was made for an
// open one.
func TestALinkMadeForAnOpenChannelEndsWhenItIsHidden(t *testing.T) {
	w := newWorld(t)
	l := w.make(w.owner, MakeRequest{ChannelID: w.chat, Ask: true})
	max := w.comeIn(l.ID)
	if l.Hidden || !w.inside(max) {
		t.Fatalf("control: hidden %v, the guest is inside: %v", l.Hidden, w.inside(max))
	}
	w.hide(w.chat)
	if w.inside(max) {
		t.Fatal("the guest is still in the channel that was hidden")
	}
	if again := w.make(w.owner, MakeRequest{ChannelID: w.chat}); !w.inside(w.comeIn(again.ID)) {
		t.Fatal("control: a link made for the hidden channel does not work")
	}
}

func TestWhatCannotBeSharedIsRefused(t *testing.T) {
	w := newWorld(t)
	otherForum := w.channel("food", "forum")
	reply := w.id(`INSERT INTO messages (channel_id, user_id, parent_id, content) VALUES ($1, $2, $3, 'me!') RETURNING id`, w.forum, w.owner.ID, w.post)
	past := w.id(`INSERT INTO messages (channel_id, user_id, title, content, created_at, expires_at) VALUES ($1, $2, 'old', 'x', NOW() - INTERVAL '2 days', NOW() - INTERVAL '1 second') RETURNING id`, w.forum, w.owner.ID)
	nowhere := uuid.New()
	for name, tc := range map[string]struct {
		req    MakeRequest
		status int
	}{
		"an unknown channel":         {MakeRequest{ChannelID: nowhere}, 404},
		"a forum without a post":     {MakeRequest{ChannelID: w.forum}, 400},
		"a Talk with a post":         {MakeRequest{ChannelID: w.talk, PostID: &w.post}, 400},
		"an unknown post":            {MakeRequest{ChannelID: w.forum, PostID: &nowhere}, 404},
		"a post of another forum":    {MakeRequest{ChannelID: otherForum, PostID: &w.post}, 404},
		"an answer in a post":        {MakeRequest{ChannelID: w.forum, PostID: &reply}, 404},
		"a post whose time has come": {MakeRequest{ChannelID: w.forum, PostID: &past}, 404},
	} {
		_, err := w.api.makeLink(as(w.member), w.member, tc.req)
		if status(err) != tc.status {
			t.Errorf("%s: got %v, want status %d", name, err, tc.status)
		}
	}
	if n := w.links(); n != 0 {
		t.Fatalf("%d links were stored", n)
	}
}

func TestNoLinkIsMadeWhileGuestsArePausedOrTheDoorIsShut(t *testing.T) {
	w := newWorld(t)
	try := func() error {
		_, err := w.api.makeLink(as(w.owner), w.owner, MakeRequest{ChannelID: w.talk})
		return err
	}
	for name, set := range map[string]string{
		"a lockdown":             `lockdown = TRUE, lockdown_until = NULL`,
		"a lockdown with an end": `lockdown = TRUE, lockdown_until = NOW() + INTERVAL '1 hour'`,
		"a pause":                `guest_pause_until = NOW() + INTERVAL '1 hour'`,
	} {
		w.exec(`UPDATE instance_settings SET ` + set)
		w.want(name, try(), 409)
		w.exec(`UPDATE instance_settings SET lockdown = FALSE, lockdown_until = NULL, guest_pause_until = NULL`)
	}
	w.exec(`UPDATE instance_settings SET lockdown = TRUE, lockdown_until = NOW() - INTERVAL '1 second', guest_pause_until = NOW() - INTERVAL '1 second'`)
	w.want("a lockdown and a pause that are over", try(), 0)
}

func TestNoLinkWhereAGuestCouldNeverTakePart(t *testing.T) {
	w := newWorld(t)
	set := func(write, speak int) {
		w.exec(`UPDATE instance_settings SET min_age_write_minutes = $1, min_age_speak_minutes = $2`, write, speak)
		w.api.Perms.Invalidate()
	}
	try := func(ch uuid.UUID) error {
		_, err := w.api.makeLink(as(w.owner), w.owner, MakeRequest{ChannelID: ch})
		return err
	}
	set(12*60, 0)
	w.want("a chat nobody new may write in for 12 hours", try(w.chat), 409)
	w.want("a Talk they may speak in", try(w.talk), 0)
	set(0, 12*60)
	w.want("a Talk nobody new may speak in for 12 hours", try(w.talk), 409)
	set(0, 12*60-1)
	w.want("a wait that ends before the visit", try(w.talk), 0)
}

func TestAMemberHasThreeOpenLinksAndAManagerTwenty(t *testing.T) {
	w := newWorld(t)
	first := w.make(w.member, MakeRequest{ChannelID: w.talk})
	w.make(w.member, MakeRequest{ChannelID: w.talk})
	w.make(w.member, MakeRequest{ChannelID: w.chat})
	again := func() error {
		_, err := w.api.makeLink(as(w.member), w.member, MakeRequest{ChannelID: w.talk})
		return err
	}
	w.want("the fourth", again(), 409)
	if err := w.api.closeLink(as(w.member), w.member, first.ID); err != nil {
		t.Fatal(err)
	}
	w.want("after closing one", again(), 0)
	w.exec(`UPDATE guest_links SET created_at = NOW() - INTERVAL '5 hours', expires_at = NOW() - INTERVAL '1 hour' WHERE created_by = $1`, w.member.ID)
	w.want("after the others ran out", again(), 0)

	w.give(w.member, perm.CreateInvites)
	w.exec(`INSERT INTO guest_links (code, scope, channel_id, created_by, max_guests, expires_at)
		SELECT 'aaaaaa' || chr(97 + n / 5) || chr(50 + n % 5), 'talk', $1, $2, 1, NOW() + INTERVAL '1 hour' FROM generate_series(1, 18) n`, w.talk, w.member.ID)
	w.want("the twentieth of a manager", again(), 0)
	w.want("the twenty-first", again(), 409)
}

// Links go with their channel, and whoever may open a Talk of their own could
// make and drop them without end: the hour counts what was made, not what is left.
func TestTenLinksAnHourAlsoWhenTheirChannelIsGone(t *testing.T) {
	w := newWorld(t)
	for range 5 {
		ch := w.channel("short-lived", "voice")
		w.make(w.member, MakeRequest{ChannelID: ch})
		w.make(w.member, MakeRequest{ChannelID: ch})
		w.exec(`DELETE FROM channels WHERE id = $1`, ch)
	}
	try := func() error {
		_, err := w.api.makeLink(as(w.member), w.member, MakeRequest{ChannelID: w.talk})
		return err
	}
	if n := w.links(); n != 0 {
		t.Fatalf("%d links are left", n)
	}
	w.want("the eleventh", try(), 429)
	if _, err := w.api.makeLink(as(w.owner), w.owner, MakeRequest{ChannelID: w.talk}); err != nil {
		t.Fatalf("another member: %v", err)
	}
	w.exec(`DELETE FROM audit_log WHERE id = (SELECT MIN(id) FROM audit_log)`) // stands for the first one an hour ago
	w.want("when the first is an hour old", try(), 0)
}

// takeCodes makes the database draw a code that is taken instead of the next n
// fresh ones.
func (w *world) takeCodes(code string, n int) {
	w.t.Helper()
	w.exec(`CREATE SEQUENCE zz_drawn`)
	w.exec(fmt.Sprintf(`CREATE FUNCTION zz_taken() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
		IF nextval('zz_drawn') <= %d THEN NEW.code := '%s'; END IF; RETURN NEW; END $$`, n, code))
	w.exec(`CREATE TRIGGER zz_taken BEFORE INSERT ON guest_links FOR EACH ROW EXECUTE FUNCTION zz_taken()`)
	w.t.Cleanup(func() {
		w.exec(`DROP TRIGGER zz_taken ON guest_links; DROP FUNCTION zz_taken(); DROP SEQUENCE zz_drawn`)
	})
}

func TestTheCodeIsInNoAuditEntryNoLogAndNoError(t *testing.T) {
	w := newWorld(t)
	var logged bytes.Buffer
	before := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logged, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(before) })

	l := w.make(w.member, MakeRequest{ChannelID: w.talk})
	w.comeIn(l.ID)
	w.takeCodes(l.Code, codeTries-1)
	if again := w.make(w.member, MakeRequest{ChannelID: w.talk}); again.Code == l.Code {
		t.Fatal("two links have one code")
	}
	w.exec(`ALTER SEQUENCE zz_drawn MINVALUE -100 RESTART -100`)
	if _, err := w.api.makeLink(as(w.member), w.member, MakeRequest{ChannelID: w.talk}); err == nil || strings.Contains(err.Error(), l.Code) {
		t.Fatalf("when no code is free: %v", err)
	}
	if err := w.api.closeLink(as(w.member), w.member, l.ID); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(logged.String(), l.Code) {
		t.Error("the log names the code")
	}
	if n := w.count(`SELECT COUNT(*) FROM audit_log WHERE audit_log::text LIKE '%' || $1 || '%'`, l.Code); n != 0 {
		t.Errorf("%d audit entries name the code", n)
	}
	if n := w.count(`SELECT COUNT(*) FROM audit_log WHERE action IN ('guest.link_create', 'guest.link_close') AND actor_id = $1
		AND channel_id = $2 AND target_type = 'guest_link' AND details->>'scope' = 'talk'`, w.member.ID, w.talk); n != 3 {
		t.Errorf("%d audit entries, want two for making and one for closing", n)
	}
}
