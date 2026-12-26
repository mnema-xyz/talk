//go:build integration

package server

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/config"
	"github.com/mnema-xyz/talk/v4/internal/push"
	"github.com/mnema-xyz/talk/v4/internal/secretbox"
)

// "Do not disturb" promises no pop-ups and no push messages, and a member who
// muted all direct messages wants none of these either: the push of a look
// keeps to it, because somebody else sets it off. The notice waits in the app.
func TestALookDoesNotRingAMemberWhoWantsQuiet(t *testing.T) {
	presence := func(value string) func(*testing.T, *client) {
		return func(t *testing.T, c *client) {
			wantStatus(t, value, c.put("/api/users/me/presence", map[string]string{"presence": value}), http.StatusOK)
		}
	}
	muteAll := func(on bool) func(*testing.T, *client) {
		return func(t *testing.T, c *client) {
			wantStatus(t, "mute all", c.put("/api/users/me/dm-settings", map[string]any{"mute_all": on, "list_collapsed": false}), http.StatusOK)
		}
	}
	for name, setting := range map[string]struct{ on, off func(*testing.T, *client) }{
		"do not disturb":            {presence("dnd"), presence("online")},
		"focus":                     {presence("focus"), presence("online")},
		"all direct messages muted": {muteAll(true), muteAll(false)},
	} {
		t.Run(name, func(t *testing.T) {
			fake := newFakePushService(t)
			a := newAppWithDeps(t, true, nil, func(d *Deps) { d.PushClient = fake })
			owner := a.seedAdmin()
			w := &activityWorld{a: a, owner: owner, alice: a.register(owner, "alice")}
			wantStatus(t, "device", w.alice.post("/api/push/subscriptions", subscription(t, "/alice-phone")), http.StatusCreated)
			w.hide(t, true)
			setting.on(t, w.alice)
			live := w.alice.dialLiveWS(a.origin())
			wantStatus(t, "look", w.look(owner, w.alice), http.StatusOK)
			if _, ok := live.expect("system_notices_changed", 2*time.Second); !ok {
				t.Error("the open app was not told")
			}
			time.Sleep(300 * time.Millisecond) // a push that is wrongly sent has arrived by now
			if got := fake.received(); len(got) != 0 {
				t.Errorf("%d pushes to a member who wants quiet", len(got))
			}
			if got := noticesOf(t, w.alice); got.Unread != 1 {
				t.Errorf("the notice does not wait in the app: %+v", got)
			}
			before := len(fake.received())
			setting.off(t, w.alice)
			wantStatus(t, "look again", w.look(owner, w.alice), http.StatusOK)
			waitFor(t, "a push once the member can be disturbed", func() bool { return len(fake.received()) == before+1 })
		})
	}
}

// A server whose DATA_KEY no longer opens the stored push key runs without
// push. The member is told all the same: at once in the open app, and by the
// notice that waits there.
func TestALookTellsTheMemberWhileThePushKeyCannotBeOpened(t *testing.T) {
	a := newAppWithDeps(t, true, func(c *config.Config) { c.DataKey = "data-key-of-today-0123456789abcdef" }, func(d *Deps) {
		if _, err := push.LoadKeys(context.Background(), d.DB, &secretbox.Box{DataKey: "data-key-from-before-0123456789abc"}); err != nil {
			t.Fatal(err)
		}
	})
	if a.router.Push != nil {
		t.Fatal("push is on: the test proves nothing")
	}
	owner := a.seedAdmin()
	w := &activityWorld{a: a, owner: owner, alice: a.register(owner, "alice")}
	w.hide(t, true)
	live := w.alice.dialLiveWS(a.origin())
	wantStatus(t, "look", w.look(owner, w.alice), http.StatusOK)
	if _, ok := live.expect("system_notices_changed", 2*time.Second); !ok {
		t.Error("the open app was not told")
	}
	if got := noticesOf(t, w.alice); got.Unread != 1 {
		t.Errorf("the notice is missing: %+v", got)
	}
}
