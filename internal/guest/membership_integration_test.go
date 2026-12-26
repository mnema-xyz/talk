//go:build integration

package guest

import (
	"context"
	"fmt"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

const testPassword = "a long enough password"

// asks lets somebody in over the Owner's link who would like to stay.
func (w *world) asks(name string) uuid.UUID {
	w.t.Helper()
	id := w.let(w.open(w.chat, 10), name, uuid.NewString())
	if err := w.api.askMembership(context.Background(), id); err != nil {
		w.t.Fatal(err)
	}
	return id
}

// allowed is somebody whom the member lets become one.
func (w *world) allowed(name string) uuid.UUID {
	w.t.Helper()
	id := w.asks(name)
	if err := w.api.allow(as(w.member), w.member, id); err != nil {
		w.t.Fatal(err)
	}
	return id
}

// signUp is what the page of a guest does who was allowed when it looked last.
func (w *world) signUp(id uuid.UUID, username string) (*auth.User, error) {
	u, _, err := w.api.signUp(context.Background(), &Visitor{ID: id, Allowed: true}, SignupRequest{Username: username, Password: testPassword})
	return u, err
}

func (w *world) isMember(id uuid.UUID) bool {
	w.t.Helper()
	return w.count(`SELECT COUNT(*) FROM users WHERE id = $1 AND NOT is_guest`, id) == 1
}

func TestAskingOnceGivesNothing(t *testing.T) {
	w := newWorld(t)
	max := w.let(w.open(w.chat, 10), "Max", "a")
	w.want("allowing without being asked", w.api.allow(as(w.member), w.member, max), 409)
	if err := w.api.askMembership(context.Background(), max); err != nil {
		t.Fatal(err)
	}
	w.want("asking twice", w.api.askMembership(context.Background(), max), 409)
	_, err := w.signUp(max, "max")
	w.want("signing up on asking alone", err, 403)
	v, err := w.api.visit(context.Background(), max, 0)
	if err != nil || v.membership() != "asked" || w.isMember(max) {
		t.Fatalf("after asking: %+v, %v", v, err)
	}
}

func TestAGuestBecomesAMemberUnderTheNameTheOthersSaw(t *testing.T) {
	w := newWorld(t)
	w.exec(`UPDATE users SET created_at = NOW() - INTERVAL '1 day'`)
	w.exec(`UPDATE instance_settings SET rules_text = '', join_limit = 0`)
	w.let(w.open(w.chat, 10), "Max", "x")
	max := w.asks("Max")
	if w.nameOf(max) != "Max 2" {
		t.Fatalf("the guest is called %q", w.nameOf(max))
	}
	if err := w.api.allow(as(w.member), w.member, max); err != nil {
		t.Fatal(err)
	}
	v, err := w.api.visit(context.Background(), max, 0)
	if err != nil || v.membership() != "allowed" {
		t.Fatalf("the guest is not told: %+v, %v", v, err)
	}
	msg := w.id(`INSERT INTO messages (channel_id, user_id, content) VALUES ($1, $2, 'x') RETURNING id`, w.chat, max)
	w.exec(`UPDATE users SET created_at = NOW() - INTERVAL '10 hours' WHERE id = $1`, max)
	u, version, err := w.api.signUp(context.Background(), v, SignupRequest{Username: " MaxM ", Password: testPassword})
	if err != nil {
		t.Fatal(err)
	}
	if u.ID != max || u.Username != "maxm" || u.DisplayName != "Max 2" || u.IsGuest || u.Role != auth.RoleUser || version != 1 {
		t.Errorf("the new member: %+v, version %d", u, version)
	}
	for what, sql := range map[string]string{
		"an account like the others":        `SELECT COUNT(*) FROM users WHERE id = $1 AND NOT is_guest AND token_version = 1 AND created_at > NOW() - INTERVAL '1 minute' AND password_hash LIKE '$2%'`,
		"taken in by Anna":                  `SELECT COUNT(*) FROM users u JOIN users b ON b.id = u.taken_in_by WHERE u.id = $1 AND b.username = 'anna'`,
		"a log entry of the member":         `SELECT COUNT(*) FROM audit_log WHERE action = 'guest.take_in' AND actor_id <> $1 AND target_id = $1::text AND target_name = 'Max 2'`,
		"a log entry of the sign-up":        `SELECT COUNT(*) FROM audit_log WHERE action = 'guest.sign_up' AND actor_id = $1 AND target_name = 'maxm'`,
		"no visit any more, but one member": `SELECT COUNT(*) FROM users WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM guests WHERE user_id = $1)`,
		"their message":                     `SELECT COUNT(*) FROM messages WHERE user_id = $1 AND id = '` + msg.String() + `'`,
	} {
		if n := w.count(sql, max); n != 1 {
			t.Errorf("%s: %d", what, n)
		}
	}
	if w.rooms.out[max] != wire.GuestSignedUp || w.gone.count() != 0 {
		t.Errorf("the guest's page was told %q, members' connections closed: %d", w.rooms.out[max], w.gone.count())
	}
	all := w.events.Snapshot()
	if last := all[len(all)-1]; last.Type != events.MemberJoined {
		t.Errorf("the last event is %s", last.Type)
	}
	snap, err := w.api.Perms.Snapshot(context.Background())
	if err != nil || snap.IsGuest(max) || !snap.Channel(perm.Subject{ID: max}, w.talk).Has(perm.ViewChannel) {
		t.Errorf("the new member has no rights of one (%v)", err)
	}
	w.want("sending them away as a guest", w.api.remove(as(w.owner), w.owner, max), 404)
}

func TestWhoMayTakeAGuestIn(t *testing.T) {
	w := newWorld(t)
	max := w.asks("Max")
	bea := perm.Subject{ID: w.user("bea", "user")}
	guest := perm.Subject{ID: w.asks("Mia")}
	w.want("a guest", w.api.allow(as(guest), guest, max), 404)

	w.everyone(perm.DefaultEveryone &^ perm.CreateMemberInvites)
	w.want("without the right to invite", w.api.allow(as(bea), bea, max), 403)
	// The right in one channel is not the right to the server.
	w.exec(`INSERT INTO permission_overwrites (channel_id, user_id, allow) VALUES ($1, $2, $3)`, w.chat, bea.ID, int64(perm.CreateMemberInvites))
	w.api.Perms.Invalidate()
	w.want("with the right in the channel only", w.api.allow(as(bea), bea, max), 403)
	_, err := w.api.membership(as(bea), bea, max)
	w.want("reading the window", err, 403)

	w.give(bea, perm.CreateMemberInvites)
	w.exec(`INSERT INTO permission_overwrites (channel_id, user_id, deny) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, w.chat, bea.ID, int64(perm.ViewChannel))
	w.exec(`UPDATE permission_overwrites SET allow = 0, deny = $3 WHERE channel_id = $1 AND user_id = $2`, w.chat, bea.ID, int64(perm.ViewChannel))
	w.api.Perms.Invalidate()
	w.want("without seeing the place", w.api.allow(as(bea), bea, max), 404)
	_, err = w.api.membership(as(bea), bea, max)
	w.want("reading about somebody unseen", err, 404)

	w.exec(`DELETE FROM permission_overwrites WHERE user_id = $1`, bea.ID)
	w.api.Perms.Invalidate()
	for range 2 {
		if err := w.api.allow(as(bea), bea, max); err != nil {
			t.Fatal(err)
		}
	}
	w.want("somebody else as well", w.api.allow(as(w.owner), w.owner, max), 409)
	if n := w.count(`SELECT COUNT(*) FROM audit_log WHERE action = 'guest.take_in'`); n != 1 {
		t.Errorf("%d entries in the log", n)
	}
}

// A yes whose giver may not give it any more counts as none.
func TestTheNextGiverIsNotStoppedByAYesThatLapsed(t *testing.T) {
	for name, change := range map[string]string{
		"right lost": fmt.Sprintf(`UPDATE roles SET permissions = permissions - %d WHERE is_everyone`, int64(perm.CreateMemberInvites)),
		"banned":     `UPDATE users SET banned_at = NOW() WHERE username = 'anna'`,
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			max := w.allowed("Max")
			w.want("while it stands", w.api.allow(as(w.owner), w.owner, max), 409)
			w.exec(change)
			w.api.Perms.Invalidate()
			if v, err := w.api.visit(context.Background(), max, 0); err != nil || v.membership() != "asked" {
				t.Errorf("the guest reads %+v, %v", v, err)
			}
			if m, err := w.api.membership(as(w.owner), w.owner, max); err != nil || m.AllowedByID != nil || m.AllowedByName != "" || m.CanTakeBack {
				t.Errorf("the window: %+v, %v", m, err)
			}
			if err := w.api.allow(as(w.owner), w.owner, max); err != nil {
				t.Fatal(err)
			}
			if _, err := w.signUp(max, "max"); err != nil {
				t.Fatal(err)
			}
			if n := w.count(`SELECT COUNT(*) FROM users WHERE id = $1 AND taken_in_by = $2`, max, w.owner.ID); n != 1 {
				t.Error("somebody else took them in")
			}
		})
	}
}

func TestTheWindowSaysWhichGuestAndWhatTheyGet(t *testing.T) {
	w := newWorld(t)
	hidden := w.channel("board", "text")
	w.hide(hidden)
	w.exec(`UPDATE instance_settings SET min_age_write_minutes = 5`)
	w.exec(`UPDATE users SET created_at = NOW() - INTERVAL '1 day'`)
	w.api.Perms.Invalidate()
	max := w.asks("ANNA")
	m, err := w.api.membership(as(w.member), w.member, max)
	if err != nil {
		t.Fatal(err)
	}
	if m.Name != "ANNA" || !m.SameName || m.LinkID == uuid.Nil || m.LinkOwnerName != "owner" || m.Place != (Place{Scope: perm.GuestChat, Name: "general"}) || m.CameAt.IsZero() ||
		m.AskedAt == nil || m.AllowedByID != nil || m.CanTakeBack || m.WriteWaitMinutes != 5 || m.Permissions != perm.DefaultEveryone {
		t.Errorf("the window: %+v", m)
	}
	var sees []string
	for _, c := range m.Sees {
		sees = append(sees, c.Name)
	}
	if len(sees) != 3 {
		t.Errorf("a new member sees %v", sees)
	}
	if m, err := w.api.membership(as(w.owner), w.owner, max); err != nil || len(m.Sees) != 3 {
		t.Errorf("the Owner is told that a new member sees %+v (%v)", m.Sees, err)
	}
	w.exec(`INSERT INTO permission_overwrites (channel_id, user_id, deny) VALUES ($1, $2, $3)`, w.forum, w.member.ID, int64(perm.ViewChannel))
	w.api.Perms.Invalidate()
	if m, err := w.api.membership(as(w.member), w.member, max); err != nil || len(m.Sees) != 2 {
		t.Errorf("a channel the member does not see is named: %+v (%v)", m.Sees, err)
	}
	if err := w.api.allow(as(w.member), w.member, max); err != nil {
		t.Fatal(err)
	}
	bea := perm.Subject{ID: w.user("bea", "user")}
	w.exec(`UPDATE users SET created_at = NOW() - INTERVAL '1 day' WHERE id = $1`, bea.ID)
	w.api.Perms.Invalidate()
	for who, tc := range map[string]struct {
		sub  perm.Subject
		back bool
	}{"who gave it": {w.member, true}, "Manage invites": {w.owner, true}, "another member": {bea, false}} {
		m, err := w.api.membership(as(tc.sub), tc.sub, max)
		if err != nil || m.AllowedByName != "anna" || m.CanTakeBack != tc.back {
			t.Errorf("%s: %+v, %v", who, m, err)
		}
	}
	if m, err := w.api.membership(as(w.member), w.member, w.asks("Zoe")); err != nil || m.SameName {
		t.Errorf("a name nobody has: %+v, %v", m, err)
	}
}

func TestWhatWasAllowedCanBeTakenBack(t *testing.T) {
	w := newWorld(t)
	max := w.allowed("Max")
	_, _, err := w.api.signUp(context.Background(), &Visitor{ID: max}, SignupRequest{Username: "max", Password: testPassword})
	w.want("a page that was not allowed when it asked", err, 403)
	bea := perm.Subject{ID: w.user("bea", "user")}
	w.want("somebody else", w.api.takeBack(as(bea), bea, max), 404)
	for name, sub := range map[string]perm.Subject{"who gave it": w.member, "Manage invites": w.owner} {
		if err := w.api.takeBack(as(sub), sub, max); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		_, err := w.signUp(max, "max")
		w.want(name+" took it back", err, 403)
		if err := w.api.allow(as(w.member), w.member, max); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := w.signUp(max, "max"); err != nil {
		t.Fatal(err)
	}
	w.want("after the sign-up", w.api.takeBack(as(w.member), w.member, max), 404)
}

// Between the yes and the sign-up everything may change.
func TestSigningUpAsksEverythingAgain(t *testing.T) {
	for name, tc := range map[string]struct {
		change string
		status int
	}{
		"nothing changed":           {`SELECT 1`, 0},
		"giver disabled":            {`UPDATE users SET disabled_at = NOW() WHERE username = 'anna'`, 403},
		"giver banned":              {`UPDATE users SET banned_at = NOW() WHERE username = 'anna'`, 403},
		"giver in time-out":         {`UPDATE users SET timeout_until = NOW() + INTERVAL '1 hour' WHERE username = 'anna'`, 403},
		"giver may not invite":      {fmt.Sprintf(`UPDATE roles SET permissions = permissions - %d WHERE is_everyone`, int64(perm.CreateMemberInvites)), 403},
		"giver does not see it":     {fmt.Sprintf(`INSERT INTO permission_overwrites (channel_id, user_id, deny) SELECT c.id, u.id, %d FROM channels c, users u WHERE c.name = 'general' AND u.username = 'anna'`, int64(perm.ViewChannel)), 403},
		"visit over":                {`UPDATE guests SET ended_at = NOW(), signup_by = NULL`, 401},
		"link closed":               {`UPDATE guest_links SET closed_at = NOW()`, 401},
		"signed out":                {`UPDATE users SET token_version = 5 WHERE is_guest`, 401},
		"paused":                    {`UPDATE instance_settings SET guest_pause_until = NOW() + INTERVAL '1 hour'`, 409},
		"lockdown":                  {`UPDATE instance_settings SET lockdown = TRUE`, 503},
		"too many new members":      {`UPDATE instance_settings SET join_limit = 1`, 503},
		"username taken":            {`INSERT INTO users (username, display_name, password_hash) VALUES ('MAX', 'x', 'x')`, 409},
		"guests count as no member": {`UPDATE instance_settings SET join_limit = 3`, 0},
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			max := w.allowed("Max")
			w.exec(tc.change)
			_, err := w.signUp(max, "max")
			w.want(name, err, tc.status)
			if w.isMember(max) != (tc.status == 0) {
				t.Errorf("a member: %t", w.isMember(max))
			}
		})
	}
}

func TestTakingInCountsLikeAnInvite(t *testing.T) {
	w := newWorld(t)
	w.exec(`UPDATE instance_settings SET member_invite_active_cap = 2, member_invite_per_hour = 3`)
	first, second, third := w.allowed("Max"), w.allowed("Mia"), w.asks("Ben")
	w.want("a third at once", w.api.allow(as(w.member), w.member, third), 409)
	_, err := auth.CreateMemberInvite(as(w.member), w.p, w.member.ID, auth.CreateMemberInviteRequest{}, false, nil)
	w.want("an invite beside them", err, 409)
	if _, err := w.signUp(first, "max"); err != nil {
		t.Fatal(err)
	}
	if err := w.api.takeBack(as(w.member), w.member, second); err != nil {
		t.Fatal(err)
	}
	if err := w.api.allow(as(w.member), w.member, third); err != nil {
		t.Fatal(err)
	}
	w.want("the fourth in an hour", w.api.allow(as(w.member), w.member, second), 429)
	if err := w.api.allow(as(w.owner), w.owner, second); err != nil {
		t.Errorf("holders of Manage invites have no such limit: %v", err)
	}
}

// The new member counts for the limit of sign-ups from the moment they are one.
func TestANewMemberCountsAsASignup(t *testing.T) {
	w := newWorld(t)
	w.exec(`UPDATE users SET created_at = NOW() - INTERVAL '1 day'`)
	max, mia := w.allowed("Max"), w.allowed("Mia")
	w.exec(`UPDATE instance_settings SET join_limit = 1`)
	if _, err := w.signUp(max, "max"); err != nil {
		t.Fatal(err)
	}
	_, err := w.signUp(mia, "mia")
	w.want("the second within the window", err, 503)
}

// The account of who allowed it goes. Whoever is first: no name is left behind,
// and neither waits for the other for ever.
func TestTheGiverIsErasedDuringASignup(t *testing.T) {
	w := newWorld(t)
	max := w.allowed("Max")
	ctx := context.Background()
	done := make(chan error, 1)
	err := pgx.BeginFunc(ctx, w.p, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, w.member.ID); err != nil {
			return err
		}
		go func() { _, err := w.signUp(max, "max"); done <- err }()
		if err := w.waitForLock(); err != nil {
			return err
		}
		for _, sql := range []string{`UPDATE guests SET signup_by = NULL WHERE signup_by = $1`, `UPDATE users SET deleted_at = NOW(), disabled_at = NOW() WHERE id = $1`} {
			if _, err := tx.Exec(ctx, sql, w.member.ID); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Errorf("the erasure: %v", err)
	}
	w.want("the sign-up", <-done, 403)
	if w.isMember(max) {
		t.Error("they became a member without anybody's word")
	}
}
