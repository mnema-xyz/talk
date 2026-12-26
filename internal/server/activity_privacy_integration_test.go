//go:build integration

package server

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/bot"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// activityWorld is a community in which alice has 7 seconds of talk time and
// one message, and everybody who could be thought to see more than a member.
type activityWorld struct {
	a                              *app
	owner, alice, bob, admin, mods *client
}

func newActivityWorld(t *testing.T, withHub bool) *activityWorld {
	t.Helper()
	a := newApp(t, withHub)
	owner := a.seedAdmin()
	w := &activityWorld{a: a, owner: owner, alice: a.register(owner, "alice"), bob: a.register(owner, "bobby"),
		admin: a.register(owner, "boss"), mods: a.register(owner, "moderator")}
	assignRoles(t, owner, w.admin, createRole(t, owner, "Admins", perm.Administrator))
	assignRoles(t, owner, w.mods, createRole(t, owner, "Moderators", perm.All&^perm.Administrator))
	a.send(w.alice, a.createChannel(owner, "general", "text"), "hi")
	if _, err := a.db.Exec(context.Background(), `UPDATE users SET voice_seconds = 100, public_voice_seconds = 7 WHERE id = $1`, w.alice.user.ID); err != nil {
		t.Fatal(err)
	}
	return w
}

func (w *activityWorld) hide(t *testing.T, on bool) {
	t.Helper()
	wantStatus(t, "hide", w.alice.put("/api/users/me/privacy", map[string]any{"hide_activity": on}), http.StatusOK)
}

func (w *activityWorld) community(t *testing.T, on bool) {
	t.Helper()
	wantStatus(t, "community switch", w.owner.put("/api/admin/onboarding", map[string]any{
		"community_name": "Test Home", "welcome_text": "", "rules_text": "", "activity_stats_enabled": on,
	}), http.StatusOK)
}

// shown renders the totals in one answer about a member: "7/1", or "-" for a
// key that is not there at all.
func shown(t *testing.T, raw json.RawMessage) string {
	t.Helper()
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		t.Fatal(err)
	}
	part := func(key string) string {
		if v, ok := fields[key]; ok {
			return string(v)
		}
		return "-"
	}
	return part("voice_seconds") + "/" + part("message_count")
}

// seen is what viewer gets about member in the member list and on the profile.
func (w *activityWorld) seen(t *testing.T, viewer, member *client) (list, profile string) {
	t.Helper()
	var members []json.RawMessage
	viewer.get("/api/members").decode(t, &members)
	id := member.user.ID.String()
	for _, m := range members {
		if strings.Contains(string(m), `"id":"`+id+`"`) {
			list = shown(t, m)
		}
	}
	return list, shown(t, viewer.get("/api/users/"+id).body)
}

func TestTotalsAreShownOnlyWhileBothSwitchesAllowIt(t *testing.T) {
	w := newActivityWorld(t, false)
	others := map[string]*client{"another member": w.bob, "the Owner": w.owner, "an Administrator": w.admin, "a moderator": w.mods}
	for _, tc := range []struct {
		name              string
		community, hidden bool
		self, other       string
	}{
		{"both as shipped", true, false, "7/1", "7/1"},
		{"hidden by the member", true, true, "7/1", "-/-"},
		{"off for the community", false, false, "-/-", "-/-"},
		{"off and hidden", false, true, "-/-", "-/-"},
		{"on again and shown again", true, false, "7/1", "7/1"},
	} {
		w.community(t, tc.community)
		w.hide(t, tc.hidden)
		if list, profile := w.seen(t, w.alice, w.alice); list != tc.self || profile != tc.self {
			t.Errorf("%s: alice sees list %s, profile %s of her own, want %s", tc.name, list, profile, tc.self)
		}
		for who, viewer := range others {
			if list, profile := w.seen(t, viewer, w.alice); list != tc.other || profile != tc.other {
				t.Errorf("%s: %s sees list %s, profile %s, want %s", tc.name, who, list, profile, tc.other)
			}
		}
	}
}

func TestTheTwoSwitchesBelongToTheirOwners(t *testing.T) {
	w := newActivityWorld(t, false)
	wantStatus(t, "signed out", w.a.anon().put("/api/users/me/privacy", map[string]any{"hide_activity": true}), http.StatusUnauthorized)
	type privacy struct {
		DMPolicy     string `json:"dm_policy"`
		HideActivity bool   `json:"hide_activity"`
	}
	put := func(body map[string]any) (got privacy) {
		t.Helper()
		res := w.alice.put("/api/users/me/privacy", body)
		wantStatus(t, "privacy", res, http.StatusOK)
		res.decode(t, &got)
		return got
	}
	// What is left out stays: a client that knows only the message policy
	// (3.3 and older) does not show the totals again by saving it.
	if got := put(map[string]any{"hide_activity": true}); got != (privacy{"everyone", true}) {
		t.Fatalf("hide: %+v", got)
	}
	if got := put(map[string]any{"dm_policy": "nobody"}); got != (privacy{"nobody", true}) {
		t.Fatalf("policy alone: %+v", got)
	}
	if got := put(map[string]any{}); got != (privacy{"nobody", true}) {
		t.Fatalf("nothing: %+v", got)
	}
	// The same for a save of the community settings without the switch.
	w.community(t, false)
	res := w.owner.put("/api/admin/onboarding", map[string]any{"community_name": "New", "welcome_text": "", "rules_text": ""})
	wantStatus(t, "rename", res, http.StatusOK)
	if !strings.Contains(string(res.body), `"activity_stats_enabled":false`) {
		t.Fatalf("a save without the switch moved it: %s", res.body)
	}
	if perms := w.bob.get("/api/permissions"); !strings.Contains(string(perms.body), `"activity_stats_enabled":false`) {
		t.Fatalf("members are not told: %s", perms.body)
	}
}

// The community's switch is the Owner's alone. An Administrator, who may save
// the rest of these settings, is refused with it, whatever it says, and then
// nothing of the request is stored; without it their save goes through and
// leaves the switch where it is.
func TestOnlyTheOwnerMovesTheCommunitySwitch(t *testing.T) {
	w := newActivityWorld(t, false)
	save := func(c *client, name string, extra map[string]any) response {
		body := map[string]any{"community_name": name, "welcome_text": "", "rules_text": ""}
		for k, v := range extra {
			body[k] = v
		}
		return c.put("/api/admin/onboarding", body)
	}
	stored := func() (name string, on bool) {
		t.Helper()
		if err := w.a.db.QueryRow(context.Background(), `SELECT community_name, activity_stats_enabled FROM instance_settings`).Scan(&name, &on); err != nil {
			t.Fatal(err)
		}
		return name, on
	}
	w.community(t, true)
	for _, start := range []bool{true, false} {
		w.community(t, start)
		for who, c := range map[string]*client{"an Administrator": w.admin, "a moderator": w.mods, "a member": w.bob} {
			for _, value := range []bool{true, false} {
				wantStatus(t, who, save(c, "Taken over", map[string]any{"activity_stats_enabled": value}), http.StatusForbidden)
			}
		}
		if name, on := stored(); on != start || name != "Test Home" {
			t.Fatalf("a refused save left %q, %v; want %q, %v", name, on, "Test Home", start)
		}
		wantStatus(t, "an Administrator without the switch", save(w.admin, "Renamed", nil), http.StatusOK)
		if name, on := stored(); on != start || name != "Renamed" {
			t.Fatalf("an Administrator's other settings: %q, %v; want %q, %v", name, on, "Renamed", start)
		}
	}
	wantStatus(t, "the Owner", save(w.owner, "Test Home", map[string]any{"activity_stats_enabled": true}), http.StatusOK)
	if _, on := stored(); !on {
		t.Fatal("the Owner's save did not move the switch")
	}
}

func TestSavingThePrivacySettingsIsLimited(t *testing.T) {
	w := newActivityWorld(t, false)
	for i := range 20 {
		w.hide(t, i%2 == 0)
	}
	wantStatus(t, "21st in a minute", w.alice.put("/api/users/me/privacy", map[string]any{"hide_activity": true}), http.StatusTooManyRequests)
	wantStatus(t, "another member", w.bob.put("/api/users/me/privacy", map[string]any{"hide_activity": true}), http.StatusOK)
}

// Open clients are told to read again, without a name: an event that said who
// hid their totals would single them out.
func TestASwitchTellsOpenClientsWithoutNamingAnyone(t *testing.T) {
	w := newActivityWorld(t, true)
	watcher := w.bob.dialLiveWS(w.a.origin())
	expect := func(what string) {
		t.Helper()
		raw, ok := watcher.expect("member_stats_changed", 2*time.Second)
		if !ok || string(raw) != "null" {
			t.Fatalf("%s: got %q (%v), want one event without a payload", what, raw, ok)
		}
	}
	w.hide(t, true)
	expect("hidden")
	w.community(t, false)
	expect("community off")
	w.hide(t, true)
	w.community(t, false)
	if raw, ok := watcher.expect("member_stats_changed", 300*time.Millisecond); ok {
		t.Fatalf("announced although nothing changed: %s", raw)
	}
}

// Hiding is about who sees the totals: they go on counting, and the member's
// own export keeps them whatever the switches say.
func TestHiddenTotalsGoOnCountingAndStayInTheMembersExport(t *testing.T) {
	a, _ := mailApp(t)
	owner := a.seedAdmin()
	w := &activityWorld{a: a, owner: owner, alice: a.register(owner, "alice"), bob: a.register(owner, "bobby")}
	open := a.createChannel(owner, "general", "text")
	w.hide(t, true)
	a.send(w.alice, open, "one")
	a.send(w.alice, open, "two")
	if _, err := a.db.Exec(context.Background(), `UPDATE users SET public_voice_seconds = 7 WHERE id = $1`, w.alice.user.ID); err != nil {
		t.Fatal(err)
	}
	w.community(t, false)
	archive, _ := a.exportArchive(w.alice)
	for _, want := range []string{`"message_count": 2`, `"public_voice_seconds": 7`, `"activity_hidden": true`} {
		if !strings.Contains(archive, want) {
			t.Errorf("the export lacks %s", want)
		}
	}
	w.community(t, true)
	w.hide(t, false)
	if list, profile := w.seen(t, w.bob, w.alice); list != "7/2" || profile != "7/2" {
		t.Errorf("shown again: list %s, profile %s, want what was counted meanwhile, 7/2", list, profile)
	}
}

// The Owner's switch is an audited setting; a member's own is nobody's
// business, so the audit log does not say who hides their totals.
func TestTheAuditLogRecordsTheCommunitySwitchOnly(t *testing.T) {
	w := newActivityWorld(t, false)
	w.hide(t, true)
	w.community(t, false)
	log := string(w.owner.get("/api/admin/audit-log").body)
	if !strings.Contains(log, "activity_stats_enabled") {
		t.Errorf("the community switch left no entry: %s", log)
	}
	if strings.Contains(log, "privacy") || strings.Contains(log, "hide_activity") || strings.Contains(log, "activity_hidden") {
		t.Errorf("the log says that a member changed their privacy: %s", log)
	}
}

// Bots get no totals, whatever the switches say.
func TestBotsNeverGetTotals(t *testing.T) {
	f := newBotFixture(t, false)
	max := f.a.register(f.owner, "max")
	wantStatus(t, "grant intent", f.owner.patch(f.botPath, map[string]any{"allowed_intents": bot.IntentGuildMembers}), http.StatusOK)
	for _, path := range []string{"/members", "/members/" + max.user.ID.String()} {
		res := f.client.get(bot.BasePath + path)
		wantStatus(t, path, res, http.StatusOK)
		if !strings.Contains(string(res.body), max.user.ID.String()) || strings.Contains(string(res.body), "voice_seconds") || strings.Contains(string(res.body), "message_count") {
			t.Errorf("%s: %s", path, res.body)
		}
	}
}

// Erasing an account leaves no trace of its choice, and resetting the switch
// shows nobody what was hidden, not even a counter that was off by some.
func TestErasureResetsTheSwitchAndTheTotals(t *testing.T) {
	w := newActivityWorld(t, false)
	w.hide(t, true)
	id := w.alice.user.ID
	if _, err := w.a.db.Exec(context.Background(), `UPDATE users SET message_count = 4711 WHERE id = $1`, id); err != nil {
		t.Fatal(err)
	}
	if res := w.a.deleteAccount(w.alice, memberPassword, ""); res.status != http.StatusNoContent {
		t.Fatalf("delete: %d %s", res.status, res.body)
	}
	if n := w.a.countRows(`SELECT COUNT(*) FROM users WHERE id = $1 AND NOT activity_hidden`, id); n != 1 {
		t.Fatal("the switch outlived the account")
	}
	if _, profile := w.seen(t, w.bob, w.alice); profile != "-/-" {
		t.Fatalf("the erased account still shows %s", profile)
	}
}
