//go:build integration

package perm_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

func (w *world) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := w.p.Exec(context.Background(), sql, args...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

func (w *world) id(t *testing.T, sql string, args ...any) uuid.UUID {
	t.Helper()
	var id uuid.UUID
	if err := w.p.QueryRow(context.Background(), sql, args...).Scan(&id); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
	return id
}

// link stores a link of the member's and returns its id.
func (w *world) link(t *testing.T, code, scope string, channel uuid.UUID, post *uuid.UUID) uuid.UUID {
	t.Helper()
	return w.id(t, `INSERT INTO guest_links (code, scope, channel_id, post_id, created_by, max_guests, expires_at)
		VALUES ($1, $2, $3, $4, $5, 10, NOW() + INTERVAL '4 hours') RETURNING id`, code, scope, channel, post, w.member.ID)
}

// guest stores a guest who came through the link.
func (w *world) guest(t *testing.T, link uuid.UUID) uuid.UUID {
	t.Helper()
	id := perm.NewGuestID()
	w.exec(t, `INSERT INTO users (id, username, display_name, password_hash, is_guest) VALUES ($1, 'guest-' || $2, 'Max', '!guest', TRUE)`, id, id.String()[:8])
	w.exec(t, `INSERT INTO guests (user_id, link_id) VALUES ($1, $2)`, id, link)
	return id
}

// there reports whether a snapshot loaded now has the guest at a place.
func (w *world) there(t *testing.T, id uuid.UUID) bool {
	t.Helper()
	w.svc.Invalidate()
	snap, err := w.svc.Snapshot(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	_, _, ok := snap.Guest(id)
	return ok
}

func TestGuestsAreLoadedWithTheirPlace(t *testing.T) {
	defer perm.OpenGuestsForTests(perm.GuestsOpen{Talk: true, Chat: true, Post: true})()
	w := newWorld(t)
	talk := w.id(t, `INSERT INTO channels (name, type) VALUES ('lounge', 'voice') RETURNING id`)
	forum := w.id(t, `INSERT INTO channels (name, type) VALUES ('trips', 'forum') RETURNING id`)
	post := w.id(t, `INSERT INTO messages (channel_id, user_id, content, title) VALUES ($1, $2, 'Rome', 'Rome') RETURNING id`, forum, w.member.ID)
	want := map[uuid.UUID]perm.GuestLink{}
	for _, l := range []perm.GuestLink{
		{ID: w.link(t, "tttttttt", "talk", talk, nil), Kind: perm.GuestTalk, Channel: talk},
		{ID: w.link(t, "cccccccc", "chat", w.channel, nil), Kind: perm.GuestChat, Channel: w.channel},
		{ID: w.link(t, "pastPAST", "post", forum, &post), Kind: perm.GuestPost, Channel: forum, Post: post},
	} {
		l.Creator = w.member.ID
		want[w.guest(t, l.ID)] = l
	}
	snap, err := w.svc.Snapshot(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for id, l := range want {
		v, p, ok := snap.Guest(id)
		if !ok || v.Link != l || v.Since.IsZero() || !p.Has(perm.ViewChannel|perm.SendMessages) {
			t.Errorf("%s: %v %+v since %v with %b, want %+v", l.Kind, ok, v.Link, v.Since, p, l)
		}
		if got := snap.Global(perm.Subject{ID: id}); got != 0 {
			t.Errorf("%s: the guest holds %b server-wide", l.Kind, got)
		}
	}
}

func TestAGuestIsNowhereOnceVisitLinkPlaceOrCreatorIsGone(t *testing.T) {
	defer perm.OpenGuestsForTests(perm.GuestsOpen{Talk: true, Chat: true, Post: true})()
	for name, sql := range map[string]string{
		"visit ended":          `UPDATE guests SET ended_at = NOW()`,
		"link closed":          `UPDATE guest_links SET closed_at = NOW()`,
		"link deleted":         `DELETE FROM guest_links`,
		"post deleted":         `DELETE FROM messages`,
		"forum deleted":        `DELETE FROM channels WHERE type = 'forum'`,
		"guests switched off":  `UPDATE instance_settings SET guest_links_enabled = FALSE`,
		"only invite managers": `UPDATE instance_settings SET guest_links_who = 'manage_invites'`,
		"creator banned":       `UPDATE users SET banned_at = NOW() WHERE username = 'member'`,
		"creator disabled":     `UPDATE users SET disabled_at = NOW() WHERE username = 'member'`,
		"guest banned for now": `UPDATE users SET banned_at = NOW(), banned_until = NOW() + INTERVAL '1 hour' WHERE is_guest`,
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			forum := w.id(t, `INSERT INTO channels (name, type) VALUES ('trips', 'forum') RETURNING id`)
			post := w.id(t, `INSERT INTO messages (channel_id, user_id, content, title) VALUES ($1, $2, 'Rome', 'Rome') RETURNING id`, forum, w.other.ID)
			max := w.guest(t, w.link(t, "pastPAST", "post", forum, &post))
			if !w.there(t, max) {
				t.Fatal("control: the guest is not there to begin with")
			}
			w.exec(t, sql)
			if w.there(t, max) {
				t.Fatal("the guest is still there")
			}
		})
	}
}

func TestATalkThatBecomesALobbyLosesItsGuests(t *testing.T) {
	defer perm.OpenGuestsForTests(perm.GuestsOpen{Talk: true})()
	w := newWorld(t)
	talk := w.id(t, `INSERT INTO channels (name, type) VALUES ('lounge', 'voice') RETURNING id`)
	max := w.guest(t, w.link(t, "tttttttt", "talk", talk, nil))
	if !w.there(t, max) {
		t.Fatal("control: the guest is not there to begin with")
	}
	w.exec(t, `UPDATE channels SET is_lobby = TRUE WHERE id = $1`, talk)
	if w.there(t, max) {
		t.Fatal("a guest is in a lobby")
	}
}

func TestTheDoorIsShutForTheLinkOfAMemberWhoMayNotAct(t *testing.T) {
	defer perm.OpenGuestsForTests(perm.GuestsOpen{Chat: true})()
	for name, sql := range map[string]string{
		"banned":     `UPDATE users SET banned_at = NOW() WHERE username = 'member'`,
		"disabled":   `UPDATE users SET disabled_at = NOW() WHERE username = 'member'`,
		"in timeout": `UPDATE users SET timeout_until = NOW() + INTERVAL '1 hour' WHERE username = 'member'`,
	} {
		w := newWorld(t)
		w.link(t, "cccccccc", "chat", w.channel, nil) // nobody came in yet
		link := perm.GuestLink{Kind: perm.GuestChat, Channel: w.channel, Creator: w.member.ID}
		may := func() bool {
			w.svc.Invalidate()
			snap, err := w.svc.Snapshot(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			return snap.MayShare(w.member, link)
		}
		if !may() {
			t.Fatal("control: the member may not share the chat to begin with")
		}
		w.exec(t, sql)
		if may() {
			t.Errorf("%s: the link still lets people in", name)
		}
	}
}

func TestAHiddenChannelKeepsOnlyGuestsOfALinkMadeForIt(t *testing.T) {
	defer perm.OpenGuestsForTests(perm.GuestsOpen{Chat: true, Hidden: true})()
	w := newWorld(t)
	w.exec(t, `INSERT INTO permission_overwrites (channel_id, role_id, allow, deny) VALUES ($1, $2, 0, $3)`, w.channel, w.everyone, int64(perm.ViewChannel))
	link := w.link(t, "cccccccc", "chat", w.channel, nil)
	w.exec(t, `UPDATE guest_links SET created_by = $1`, w.owner.ID)
	max := w.guest(t, link)
	if w.there(t, max) {
		t.Fatal("a guest of an ordinary link is in a hidden channel")
	}
	w.exec(t, `UPDATE guest_links SET hidden = TRUE, ask = TRUE`)
	if !w.there(t, max) {
		t.Fatal("the guest of a link made for the hidden channel is not there")
	}
}

func TestGuestLinksWorkWithoutASwitchOfTheBuild(t *testing.T) {
	w := newWorld(t)
	if !w.there(t, w.guest(t, w.link(t, "cccccccc", "chat", w.channel, nil))) {
		t.Fatal("a guest of a chat is nowhere")
	}
}

func TestAFormerGuestIsLoadedAsAMember(t *testing.T) {
	w := newWorld(t)
	max := perm.Subject{ID: w.guest(t, w.link(t, "cccccccc", "chat", w.channel, nil))}
	w.exec(t, `UPDATE users SET is_guest = FALSE, taken_in_by = $2 WHERE id = $1`, max.ID, w.member.ID)
	w.svc.Invalidate()
	if p, err := w.svc.Global(context.Background(), max); err != nil || p != perm.DefaultEveryone {
		t.Fatalf("the new member holds %b, %v", p, err)
	}
}

func TestTheDatabaseKeepsGuestsPlain(t *testing.T) {
	w := newWorld(t)
	max := w.guest(t, w.link(t, "cccccccc", "chat", w.channel, nil))
	for name, set := range map[string]string{
		"a password":     `password_hash = '$2a$12$abcdefghijklmnopqrstuv'`,
		"an e-mail":      `email = 'max@example.org'`,
		"the Owner":      `role = 'admin'`,
		"a bot":          `is_bot = TRUE`,
		"taken in":       `taken_in_by = (SELECT id FROM users WHERE username = 'member')`,
		"an unmarked id": `id = gen_random_uuid()`,
	} {
		if _, err := w.p.Exec(context.Background(), `UPDATE users SET `+set+` WHERE id = $1`, max); err == nil {
			t.Errorf("a guest may have %s", name)
		}
	}
	if _, err := w.p.Exec(context.Background(), `UPDATE users SET is_guest = TRUE WHERE id = $1`, w.member.ID); err == nil {
		t.Error("a member could be made a guest")
	}
}
