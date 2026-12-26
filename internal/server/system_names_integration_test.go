//go:build integration

package server

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
)

// The names the system speaks under. A notice from the system is only worth
// something if nobody else can call themselves that.

const systemNameRefusal = "this name is reserved for messages from the system"

func wantSystemName(t *testing.T, what string, res response) {
	t.Helper()
	if res.status != http.StatusBadRequest || !strings.Contains(string(res.body), systemNameRefusal) {
		t.Errorf("%s: %d %s, want 400 and why", what, res.status, res.body)
	}
}

func TestNobodyRegistersUnderANameOfTheSystem(t *testing.T) {
	a := newApp(t, false)
	owner := a.seedAdmin()
	var invite struct {
		Code string `json:"code"`
	}
	owner.post("/api/admin/invites", map[string]any{"max_uses": 1}).decode(t, &invite)
	register := func(username, display string) response {
		return a.anon().post("/api/auth/register", map[string]string{
			"username": username, "display_name": display, "password": memberPassword, "invite_code": invite.Code})
	}
	wantSystemName(t, "username", register("Mnema Talk", ""))
	wantSystemName(t, "display name", register("nora", "Mnema Talk (System)"))
	// None of the refusals used up the invite.
	wantStatus(t, "an ordinary name", register("nora", "Nora"), http.StatusCreated)
}

func TestNobodyRenamesThemselvesToANameOfTheSystem(t *testing.T) {
	w := newActivityWorld(t, false)
	save := func(c *client, name, bio string) response {
		return c.put("/api/users/me/profile", map[string]string{"display_name": name, "bio": bio})
	}
	for who, c := range map[string]*client{"a member": w.bob, "the Owner": w.owner} {
		for _, name := range []string{"System", "s y s t e m", "Mnema Talk", "Mnema TaIk"} {
			wantSystemName(t, who+" as "+name, save(c, name, ""))
		}
	}
	// Somebody who had the name before it was reserved keeps it, and can save
	// the rest of their profile; once given up it is gone.
	w.sql(t, `UPDATE users SET display_name = 'System' WHERE id = $1`, w.alice.user.ID)
	res := save(w.alice, "System", "new bio")
	wantStatus(t, "keeps the name", res, http.StatusOK)
	if !strings.Contains(string(res.body), `"display_name":"System"`) || !strings.Contains(string(res.body), "new bio") {
		t.Errorf("kept: %s", res.body)
	}
	wantSystemName(t, "another spelling", save(w.alice, "SYSTEM", ""))
	wantStatus(t, "gives it up", save(w.alice, "Alice", ""), http.StatusOK)
	wantSystemName(t, "wants it back", save(w.alice, "System", ""))

	// A username from before stays the name an empty display name stands for.
	w.sql(t, `UPDATE users SET username = 'system' WHERE id = $1`, w.bob.user.ID)
	wantStatus(t, "back to the username", save(w.bob, "", ""), http.StatusOK)
	// A long one whose start reads as the system does not become it that way.
	w.sql(t, `UPDATE users SET username = 'mnema_talk______________xyz' WHERE id = $1`, w.mods.user.ID)
	wantSystemName(t, "back to a cut username", save(w.mods, "", ""))
}

func TestNickFollowsTheSameRule(t *testing.T) {
	f := newBuiltinsFixture(t)
	wantSystemName(t, "/nick", f.run(f.member, "nick", map[string]any{"name": "Mnema Talk"}))
	wantStatus(t, "/nick to an ordinary name", f.run(f.member, "nick", map[string]any{"name": "Grumpy"}), http.StatusOK)
}

func TestNoBotTakesANameOfTheSystem(t *testing.T) {
	a := newApp(t, false)
	owner := a.seedAdmin()
	wantSystemName(t, "create", owner.post("/api/admin/bots", map[string]any{"name": "System"}))
	wantSystemName(t, "manifest", owner.post("/api/admin/bots/manifests/check", testManifest("Mnema Talk")))
	b := createBot(t, owner, "helper")
	path := "/api/admin/bots/" + b.ID.String()
	wantSystemName(t, "rename", owner.patch(path, map[string]any{"name": "Mnema  Talk"}))
	if _, err := a.db.Exec(context.Background(), `UPDATE bots SET name = 'System' WHERE id = $1`, b.ID); err != nil {
		t.Fatal(err)
	}
	wantStatus(t, "a bot that has the name keeps it", owner.patch(path, map[string]any{"name": "System", "disabled": false}), http.StatusOK)
}

func TestNoWebhookSpeaksUnderANameOfTheSystem(t *testing.T) {
	a := newApp(t, false)
	owner := a.seedAdmin()
	ch := a.createChannel(owner, "alerts", "text")
	hooks := "/api/admin/channels/" + ch.String() + "/webhooks"
	for _, name := range []string{"System", "Mnema Talk", "Mnema Talk              and more"} {
		wantSystemName(t, "create "+name, owner.post(hooks, map[string]any{"name": name}))
	}
	res := owner.post(hooks, map[string]any{"name": "Monitoring"})
	wantStatus(t, "create", res, http.StatusCreated)
	var hook struct {
		ID    uuid.UUID `json:"id"`
		Token string    `json:"token"`
	}
	res.decode(t, &hook)
	path := "/api/admin/webhooks/" + hook.ID.String()
	wantSystemName(t, "rename", owner.patch(path, map[string]any{"name": "S y s t e m"}))

	// A tool that posts as "System" still gets its message through, under the
	// webhook's own name.
	post := func(username string) string {
		t.Helper()
		res := a.anon().post("/api/webhooks/"+hook.ID.String()+"/"+hook.Token+"?wait=true", map[string]any{"content": "disk is full", "username": username})
		if res.status != http.StatusOK || !strings.Contains(string(res.body), "disk is full") {
			t.Fatalf("post as %q: %d %s", username, res.status, res.body)
		}
		return string(res.body)
	}
	for _, username := range []string{"System", "MNEMA TALK", "Mnema Talk (System)"} {
		if got := post(username); !strings.Contains(got, `"display_name":"Monitoring"`) || strings.Contains(got, username) {
			t.Errorf("posted as %q: %s", username, got)
		}
	}
	if got := post("Disk watch"); !strings.Contains(got, `"display_name":"Disk watch"`) {
		t.Errorf("an ordinary username: %s", got)
	}
	if _, err := a.db.Exec(context.Background(), `UPDATE webhooks SET name = 'System' WHERE id = $1`, hook.ID); err != nil {
		t.Fatal(err)
	}
	wantStatus(t, "a webhook that has the name keeps it", owner.patch(path, map[string]any{"name": "System", "allow_embeds": false}), http.StatusOK)
}
