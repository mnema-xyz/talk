//go:build integration

package server

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

type systemNotice struct {
	ID        uuid.UUID `json:"id"`
	Kind      string    `json:"kind"`
	ActorName string    `json:"actor_name"`
	Count     int       `json:"count"`
	LastAt    string    `json:"last_at"`
	Read      bool      `json:"read"`
	// Where a notice about a "Who's in?" leads.
	ChannelID *uuid.UUID `json:"channel_id"`
	MessageID *uuid.UUID `json:"message_id"`
}

type systemNotices struct {
	Items  []systemNotice `json:"items"`
	Unread int            `json:"unread"`
}

func noticesOf(t *testing.T, c *client) (got systemNotices) {
	t.Helper()
	res := c.get("/api/me/system-notices")
	wantStatus(t, "notices", res, http.StatusOK)
	res.decode(t, &got)
	return got
}

func (w *activityWorld) look(c *client, member *client) response {
	return c.post("/api/admin/users/"+member.user.ID.String()+"/activity-view", nil)
}

// untold fails when a refused look left anything behind.
func (w *activityWorld) untold(t *testing.T, what string) {
	t.Helper()
	if n := w.a.countRows(`SELECT COUNT(*) FROM system_notices`); n != 0 {
		t.Errorf("%s: %d notices written", what, n)
	}
	if n := w.a.countRows(`SELECT COUNT(*) FROM audit_log WHERE action = 'user.activity_view'`); n != 0 {
		t.Errorf("%s: %d audit entries written", what, n)
	}
}

func TestTheOwnersLookAnswersOnceAndTellsTheMember(t *testing.T) {
	w := newActivityWorld(t, true)
	w.hide(t, true)
	profile := "/api/users/" + w.alice.user.ID.String()
	before := w.owner.get(profile)
	alice, bob := w.alice.dialLiveWS(w.a.origin()), w.bob.dialLiveWS(w.a.origin())

	res := w.look(w.owner, w.alice)
	wantStatus(t, "look", res, http.StatusOK)
	if got := shown(t, res.body); got != "7/1" || res.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("look: %s, Cache-Control %q", got, res.header.Get("Cache-Control"))
	}
	if raw, ok := alice.expect("system_notices_changed", 2*time.Second); !ok || string(raw) != "null" {
		t.Fatalf("the member was not told: %q %v", raw, ok)
	}
	if raw, ok := bob.expect("system_notices_changed", 200*time.Millisecond); ok {
		t.Fatalf("another member was told: %s", raw)
	}
	got := noticesOf(t, w.alice)
	if len(got.Items) != 1 || got.Unread != 1 || got.Items[0].Kind != "activity_viewed" || got.Items[0].Count != 1 || got.Items[0].Read {
		t.Fatalf("notices: %+v", got)
	}
	// Nothing stays unlocked, and the ordinary answer gives nothing away: the
	// Owner gets, byte for byte, what every other member gets.
	after, other := w.owner.get(profile), w.bob.get(profile)
	if string(after.body) != string(before.body) || string(after.body) != string(other.body) || after.status != other.status {
		t.Fatalf("the profile changed with the look:\nbefore %s\nafter  %s\nbob    %s", before.body, after.body, other.body)
	}
	if list, prof := w.seen(t, w.owner, w.alice); list != "-/-" || prof != "-/-" {
		t.Fatalf("after the look the Owner sees list %s, profile %s", list, prof)
	}
}

// No role gets the look, Administrator least of all, and a refused try tells
// nobody anything.
func TestOnlyTheOwnerMayLook(t *testing.T) {
	w := newActivityWorld(t, false)
	w.hide(t, true)
	for who, c := range map[string]*client{"an Administrator": w.admin, "a moderator": w.mods, "a member": w.bob, "the member": w.alice} {
		res := w.look(c, w.alice)
		wantStatus(t, who, res, http.StatusForbidden)
		if strings.Contains(string(res.body), "voice_seconds") {
			t.Errorf("%s: %s", who, res.body)
		}
	}
	wantStatus(t, "signed out", w.look(w.a.anon(), w.alice), http.StatusUnauthorized)
	w.untold(t, "refused")
}

func TestThereIsNothingToLookAt(t *testing.T) {
	w := newActivityWorld(t, false)
	wantStatus(t, "not hidden", w.look(w.owner, w.alice), http.StatusConflict)
	wantStatus(t, "unknown", w.owner.post("/api/admin/users/"+uuid.NewString()+"/activity-view", nil), http.StatusNotFound)
	wantStatus(t, "no id", w.owner.post("/api/admin/users/x/activity-view", nil), http.StatusBadRequest)
	b := createBot(t, w.owner, "helper")
	wantStatus(t, "a bot", w.owner.post("/api/admin/users/"+b.UserID.String()+"/activity-view", nil), http.StatusNotFound)
	w.hide(t, true)
	w.community(t, false)
	res := w.look(w.owner, w.alice)
	wantStatus(t, "community off", res, http.StatusConflict)
	if strings.Contains(string(res.body), "voice_seconds") {
		t.Errorf("community off: %s", res.body)
	}
	w.untold(t, "nothing to look at")
}

// The message comes first: when the notice or the audit entry cannot be
// written there are no totals, and the other one is not left behind.
func TestWithoutTheNoticeOrTheEntryThereAreNoTotals(t *testing.T) {
	w := newActivityWorld(t, false)
	w.hide(t, true)
	ctx := context.Background()
	if _, err := w.a.db.Exec(ctx, `CREATE FUNCTION refuse_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'write refused'; END $$`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = w.a.db.Exec(ctx, `DROP FUNCTION refuse_write() CASCADE`) })
	for _, table := range []string{"system_notices", "audit_log"} {
		if _, err := w.a.db.Exec(ctx, `CREATE TRIGGER refuse BEFORE INSERT ON `+table+` FOR EACH ROW EXECUTE FUNCTION refuse_write()`); err != nil {
			t.Fatal(err)
		}
		res := w.look(w.owner, w.alice)
		wantStatus(t, table, res, http.StatusInternalServerError)
		if strings.Contains(string(res.body), "voice_seconds") || strings.Contains(string(res.body), "message_count") {
			t.Errorf("%s failed and the totals went out: %s", table, res.body)
		}
		w.untold(t, table)
		if _, err := w.a.db.Exec(ctx, `DROP TRIGGER refuse ON `+table); err != nil {
			t.Fatal(err)
		}
	}
	wantStatus(t, "both writable again", w.look(w.owner, w.alice), http.StatusOK)
}

func TestLooksWithinTenMinutesShareANoticeThatCounts(t *testing.T) {
	w := newActivityWorld(t, false)
	w.hide(t, true)
	look := func() {
		t.Helper()
		wantStatus(t, "look", w.look(w.owner, w.alice), http.StatusOK)
	}
	look()
	first := noticesOf(t, w.alice)
	res := w.alice.post("/api/me/system-notices/read", map[string]string{"until": first.Items[0].LastAt})
	wantStatus(t, "read", res, http.StatusOK)
	if got := noticesOf(t, w.alice); got.Unread != 0 || !got.Items[0].Read {
		t.Fatalf("after reading: %+v", got)
	}
	look()
	look()
	got := noticesOf(t, w.alice)
	if len(got.Items) != 1 || got.Items[0].Count != 3 || got.Unread != 1 || got.Items[0].LastAt == first.Items[0].LastAt {
		t.Fatalf("three looks: %+v", got)
	}
	// Reading what was there before the last look leaves that one unread.
	wantStatus(t, "read the first", w.alice.post("/api/me/system-notices/read", map[string]string{"until": first.Items[0].LastAt}), http.StatusOK)
	if got := noticesOf(t, w.alice); got.Unread != 1 {
		t.Fatalf("a look the member has not seen was marked read: %+v", got)
	}
	if _, err := w.a.db.Exec(context.Background(), `UPDATE system_notices SET created_at = created_at - INTERVAL '11 minutes'`); err != nil {
		t.Fatal(err)
	}
	look()
	if got := noticesOf(t, w.alice); len(got.Items) != 2 || got.Items[0].Count != 1 || got.Items[1].Count != 3 {
		t.Fatalf("a look after ten minutes: %+v", got)
	}
}

// Ten looks an hour at one member: every look that was answered is counted,
// and the eleventh tells nobody.
func TestLooksAtOneMemberAreLimitedAndAllCounted(t *testing.T) {
	w := newActivityWorld(t, false)
	w.hide(t, true)
	for range 10 {
		wantStatus(t, "one of ten", w.look(w.owner, w.alice), http.StatusOK)
	}
	res := w.look(w.owner, w.alice)
	wantStatus(t, "the eleventh", res, http.StatusTooManyRequests)
	if res.header.Get("Retry-After") != "600" {
		t.Errorf("Retry-After %q, want 600", res.header.Get("Retry-After"))
	}
	if got := noticesOf(t, w.alice); len(got.Items) != 1 || got.Items[0].Count != 10 {
		t.Fatalf("notices %+v, want one that says 10", got)
	}
	if n := w.a.countRows(`SELECT COUNT(*) FROM audit_log WHERE action = 'user.activity_view'`); n != 10 {
		t.Fatalf("%d audit entries for 10 looks", n)
	}
	wantStatus(t, "bob hides", w.bob.put("/api/users/me/privacy", map[string]any{"hide_activity": true}), http.StatusOK)
	wantStatus(t, "another member", w.look(w.owner, w.bob), http.StatusOK)
	w.sql(t, `UPDATE system_notices SET created_at = created_at - INTERVAL '61 minutes', last_at = last_at - INTERVAL '61 minutes'`)
	wantStatus(t, "an hour later", w.look(w.owner, w.alice), http.StatusOK)
}

// The member shows and hides while the Owner looks, several looks at once:
// every answer has its count and its entry, and nothing else has.
func TestEveryAnswerIsCountedWhileTheMemberSwitches(t *testing.T) {
	w := newActivityWorld(t, false)
	stop := make(chan struct{})
	var member sync.WaitGroup
	member.Go(func() {
		for on := true; ; on = !on {
			select {
			case <-stop:
				return
			default:
				_, _ = w.a.db.Exec(context.Background(), `UPDATE users SET activity_hidden = $2 WHERE id = $1`, w.alice.user.ID, on)
			}
		}
	})
	var mu sync.Mutex
	answered := 0
	for range 25 {
		var looks sync.WaitGroup
		for range 4 {
			looks.Go(func() {
				if w.look(w.owner, w.alice).status == http.StatusOK {
					mu.Lock()
					answered++
					mu.Unlock()
				}
			})
		}
		looks.Wait()
		w.sql(t, `UPDATE system_notices SET last_at = last_at - INTERVAL '2 hours'`)
	}
	close(stop)
	member.Wait()
	w.sql(t, `UPDATE users SET activity_hidden = TRUE WHERE id = $1`, w.alice.user.ID)
	wantStatus(t, "a last look", w.look(w.owner, w.alice), http.StatusOK)
	answered++
	counted := w.a.countRows(`SELECT COALESCE(SUM(count), 0) FROM system_notices`)
	logged := w.a.countRows(`SELECT COUNT(*) FROM audit_log WHERE action = 'user.activity_view'`)
	if answered != counted || answered != logged {
		t.Errorf("%d looks answered, %d counted, %d in the audit log", answered, counted, logged)
	}
}

// Who is no longer the Owner has no look any more, with the same session.
func TestAFormerOwnerLosesTheLookAtOnce(t *testing.T) {
	w := newActivityWorld(t, false)
	w.hide(t, true)
	w.sql(t, `UPDATE users SET role = 'user' WHERE id = $1`, w.owner.user.ID)
	wantStatus(t, "former Owner", w.look(w.owner, w.alice), http.StatusForbidden)
	w.untold(t, "former Owner")
}

// Who cannot sign in cannot read the notice: there is no look at them, and the
// refusal does not say whether they hide anything. Once they are back it works.
func TestThereIsNoLookAtAMemberWhoCannotSignIn(t *testing.T) {
	for state, set := range map[string]struct {
		on, off func(owner *client, path string) response
	}{
		"disabled": {
			func(o *client, path string) response { return o.post(path+"/disable", nil) },
			func(o *client, path string) response { return o.post(path+"/enable", nil) }},
		"banned": {
			func(o *client, path string) response { return o.post(path+"/ban", map[string]any{"reason": "x"}) },
			func(o *client, path string) response { return o.delete(path + "/ban") }},
	} {
		t.Run(state, func(t *testing.T) {
			w := newActivityWorld(t, false)
			path := "/api/admin/users/" + w.alice.user.ID.String()
			wantStatus(t, state, set.on(w.owner, path), http.StatusNoContent)
			for _, hidden := range []bool{false, true} {
				w.sql(t, `UPDATE users SET activity_hidden = $2 WHERE id = $1`, w.alice.user.ID, hidden)
				res := w.look(w.owner, w.alice)
				if res.status != http.StatusConflict || !strings.Contains(string(res.body), "this member cannot sign in and would not be told") {
					t.Errorf("hidden %v: %d %s, want 409 and why", hidden, res.status, res.body)
				}
			}
			w.untold(t, state)
			wantStatus(t, "back", set.off(w.owner, path), http.StatusNoContent)
			wantStatus(t, "look", w.look(w.owner, w.alice), http.StatusOK)
			if got := noticesOf(t, w.a.login("alice", memberPassword)); got.Unread != 1 {
				t.Errorf("after coming back: %+v", got)
			}
		})
	}
}

// The member deletes their account while the Owner looks: a look that was
// answered has its entry, and no notice outlives the account.
func TestErasureAndLookAtOnce(t *testing.T) {
	for i := range 6 {
		w := newActivityWorld(t, false)
		w.hide(t, true)
		var look, gone response
		var both sync.WaitGroup
		both.Go(func() {
			time.Sleep(time.Duration(i*40) * time.Millisecond) // another overlap each round
			look = w.look(w.owner, w.alice)
		})
		both.Go(func() { gone = w.a.deleteAccount(w.alice, memberPassword, "") })
		both.Wait()
		left := w.a.countRows(`SELECT COUNT(*) FROM system_notices WHERE user_id = $1`, w.alice.user.ID)
		entries := w.a.countRows(`SELECT COUNT(*) FROM audit_log WHERE action = 'user.activity_view'`)
		if gone.status != http.StatusNoContent || left != 0 || (look.status == http.StatusOK) != (entries == 1) {
			t.Errorf("round %d: look %d, erasure %d, notices left %d, entries %d", i, look.status, gone.status, left, entries)
		}
	}
}

// A notice belongs to one member: nobody else reads, changes or creates it.
func TestNoticesAreTheMembersAloneAndCannotBeForged(t *testing.T) {
	w := newActivityWorld(t, false)
	w.hide(t, true)
	wantStatus(t, "look", w.look(w.owner, w.alice), http.StatusOK)
	mine := noticesOf(t, w.alice).Items[0]
	future := time.Now().Add(time.Hour).Format(time.RFC3339)
	for who, c := range map[string]*client{"a member": w.bob, "an Administrator": w.admin, "the Owner": w.owner} {
		if got := noticesOf(t, c); len(got.Items) != 0 || got.Unread != 0 {
			t.Errorf("%s reads %+v", who, got)
		}
		wantStatus(t, who+" marks read", c.post("/api/me/system-notices/read", map[string]string{"until": future}), http.StatusOK)
		wantStatus(t, who+" names a member", c.post("/api/me/system-notices/read", map[string]any{"until": future, "user_id": w.alice.user.ID}), http.StatusBadRequest)
	}
	wantStatus(t, "signed out", w.a.anon().get("/api/me/system-notices"), http.StatusUnauthorized)
	if got := noticesOf(t, w.alice); got.Unread != 1 || got.Items[0] != mine {
		t.Fatalf("somebody else changed the notice: %+v, was %+v", got, mine)
	}
	// The two routes above and the Owner's look are all there is: no route
	// creates, edits or deletes a notice.
	var routes []string
	for _, r := range apiRoutes(t, w.a) {
		// A Talk waiting notice is a push, not a notice of the system.
		if strings.Contains(r.pattern, "notice") && !strings.Contains(r.pattern, "talk-notice") || strings.Contains(r.pattern, "activity-view") {
			routes = append(routes, r.method+" "+r.pattern)
		}
	}
	if len(routes) != 3 {
		t.Fatalf("routes about notices: %v", routes)
	}
}

// The notice speaks with the system's voice, so the Owner cannot write into it:
// it names the username, which nobody can change, never the display name, and a
// new display name starts no new notice.
func TestANoticeNamesTheOwnerByUsernameWhateverTheyCallThemselves(t *testing.T) {
	w := newActivityWorld(t, false)
	w.hide(t, true)
	for _, name := range []string{"I know where you live", "Berlin Police", ""} {
		wantStatus(t, "rename", w.owner.put("/api/users/me/profile", map[string]string{"display_name": name, "bio": ""}), http.StatusOK)
		wantStatus(t, "look", w.look(w.owner, w.alice), http.StatusOK)
	}
	got := noticesOf(t, w.alice)
	if len(got.Items) != 1 || got.Items[0].ActorName != w.owner.user.Username || got.Items[0].Count != 3 {
		t.Fatalf("notices %+v, want one that names %q and says 3", got, w.owner.user.Username)
	}
}

// The entry says that a member hides their totals: only the Owner reads it,
// however an Administrator asks.
func TestTheAuditEntryOfALookIsTheOwnersAlone(t *testing.T) {
	w := newActivityWorld(t, false)
	w.hide(t, true)
	wantStatus(t, "look", w.look(w.owner, w.alice), http.StatusOK)
	for _, query := range []string{"", "action=user.activity_view", "target_id=" + w.alice.user.ID.String()} {
		page := auditEntries(t, w.owner, query)
		found := false
		for _, e := range page.Entries {
			found = found || e.Action == "user.activity_view" && e.TargetID == w.alice.user.ID.String()
		}
		if !found {
			t.Errorf("the Owner does not find the entry with %q", query)
		}
		for who, c := range map[string]*client{"an Administrator": w.admin, "an auditor": w.mods} {
			if raw, _ := json.Marshal(auditEntries(t, c, query)); strings.Contains(string(raw), "activity_view") {
				t.Errorf("%s reads the entry with %q: %s", who, query, raw)
			}
		}
	}
	if page := auditEntries(t, w.admin, ""); len(page.Entries) == 0 {
		t.Fatal("the Administrator reads nothing at all: the test proves nothing")
	}
}

func TestNoticesAreExportedAndErasedWithTheAccount(t *testing.T) {
	a, _ := mailApp(t)
	owner := a.seedAdmin()
	w := &activityWorld{a: a, owner: owner, alice: a.register(owner, "alice"), bob: a.register(owner, "bobby")}
	w.hide(t, true)
	wantStatus(t, "bob hides", w.bob.put("/api/users/me/privacy", map[string]any{"hide_activity": true}), http.StatusOK)
	wantStatus(t, "look", w.look(owner, w.alice), http.StatusOK)
	wantStatus(t, "look at bob", w.look(owner, w.bob), http.StatusOK)
	if archive, _ := a.exportArchive(w.alice); !strings.Contains(archive, `"kind": "activity_viewed"`) {
		t.Error("the export lacks the notice")
	}
	// Alice was the Owner once: her name leaves bob's notice with her account.
	if _, err := a.db.Exec(context.Background(), `UPDATE system_notices SET actor_id = $1, actor_name = 'Alice' WHERE user_id = $2`, w.alice.user.ID, w.bob.user.ID); err != nil {
		t.Fatal(err)
	}
	if res := a.deleteAccount(w.alice, memberPassword, ""); res.status != http.StatusNoContent {
		t.Fatalf("delete: %d %s", res.status, res.body)
	}
	if n := a.countRows(`SELECT COUNT(*) FROM system_notices WHERE user_id = $1`, w.alice.user.ID); n != 0 {
		t.Errorf("%d notices outlived the account", n)
	}
	if got := noticesOf(t, w.bob); len(got.Items) != 1 || got.Items[0].ActorName != "" {
		t.Errorf("bob's notice still names her: %+v", got)
	}
}
