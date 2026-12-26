//go:build integration

package server

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/config"
	"github.com/mnema-xyz/talk/v4/internal/metrics"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// A push held in the coalescing window when the member loses the channel or
// the account: the window's end re-checks access (Service.flush in
// internal/push/service.go), so nothing more is sent. The test ends the window
// itself, after the push is held and the right is gone: with a short window
// (400 ms) a busy machine took longer than that to take the right away, and
// the push went out as it should have.
func TestAHeldPushIsDroppedWhenTheRightGoesInsideTheWindow(t *testing.T) {
	rows := []struct {
		name   string
		revoke func(t *testing.T, owner, bob *client, ch uuid.UUID)
	}{
		{"nothing changes (control: the held push is sent)", nil},
		{"role removed", func(t *testing.T, owner, bob *client, _ uuid.UUID) { assignRoles(t, owner, bob) }},
		{"channel made private", func(t *testing.T, owner, _ *client, ch uuid.UUID) {
			wantStatus(t, "hide", putOverwrites(owner, "channels", ch, overwrite("role", everyoneID(t, owner), 0, perm.ViewChannel)), http.StatusNoContent)
		}},
		{"banned", func(t *testing.T, owner, bob *client, _ uuid.UUID) {
			wantStatus(t, "ban", owner.post("/api/admin/users/"+bob.user.ID.String()+"/ban", map[string]any{"reason": ""}), http.StatusNoContent)
		}},
		{"account disabled", func(t *testing.T, owner, bob *client, _ uuid.UUID) {
			wantStatus(t, "disable", owner.post("/api/admin/users/"+bob.user.ID.String()+"/disable", nil), http.StatusNoContent)
		}},
	}
	for _, row := range rows {
		t.Run(strings.ReplaceAll(row.name, " ", "_"), func(t *testing.T) {
			fake := newFakePushService(t)
			a := newAppWithDeps(t, true, func(*config.Config) {}, func(d *Deps) {
				d.PushClient = fake
				d.PushBurst = time.Hour // ended by EndWindows below
			})
			owner := a.seedAdmin()
			bob := a.register(owner, "bob")
			staff := createRole(t, owner, "Staff", 0)
			assignRoles(t, owner, bob, staff)
			ch := a.createChannel(owner, "staff", "text")
			wantStatus(t, "private", putOverwrites(owner, "channels", ch,
				overwrite("role", everyoneID(t, owner), 0, perm.ViewChannel), overwrite("role", staff, perm.ViewChannel, 0)), http.StatusNoContent)
			wantStatus(t, "device", bob.post("/api/push/subscriptions", subscription(t, "/bob-phone")), http.StatusCreated)

			a.send(owner, ch, "first")
			fake.waitFor(t, "/bob-phone")
			a.send(owner, ch, "second, held for the window")
			waitFor(t, "the second push is held", func() bool { return a.router.Push.HeldPushes() == 1 })
			dropped := metrics.PushDeliveries.With("dropped")
			before := dropped.Load()
			if row.revoke == nil {
				a.router.Push.EndWindows()
				waitFor(t, "the held push arrives", func() bool { return len(fake.received()) == 2 })
				return
			}
			row.revoke(t, owner, bob, ch)
			a.router.Push.EndWindows()
			// The end of the window has decided by now: one push dropped is the
			// one that was held, and nothing was handed to the senders.
			if n := dropped.Load() - before; n != 1 || len(fake.received()) != 1 {
				t.Fatalf("%s: %d pushes dropped and %d sent, want the held one dropped and the first one sent", row.name, n, len(fake.received()))
			}
		})
	}
}
