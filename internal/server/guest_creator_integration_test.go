//go:build integration

package server

import (
	"context"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// TestGuestsAreOutAsSoonAsTheirHostMayNotShareAnyMore acts through the API and
// asks the running server right after the answer. It must not drop the cached
// permissions itself: that they are read again is what it is about.
func TestGuestsAreOutAsSoonAsTheirHostMayNotShareAnyMore(t *testing.T) {
	t.Cleanup(perm.OpenGuestsForTests(perm.GuestsOpen{Talk: true}))
	type scene struct {
		admin, host *client
		role        uuid.UUID // the one that lets the host invite
	}
	user := func(s scene) string { return "/api/admin/users/" + s.host.user.ID.String() }
	for name, act := range map[string]func(s scene) response{
		"ban": func(s scene) response { return s.admin.post(user(s)+"/ban", map[string]any{"reason": "x"}) },
		"disable": func(s scene) response {
			return s.admin.post(user(s)+"/disable", nil)
		},
		"account deleted": func(s scene) response {
			return s.host.post("/api/users/me/delete", map[string]any{"current_password": "member-password-123"})
		},
		"timeout": func(s scene) response {
			return s.admin.post(user(s)+"/timeout", map[string]any{"duration_seconds": 3600})
		},
		"role taken": func(s scene) response {
			return s.admin.put(user(s)+"/roles", map[string]any{"role_ids": []uuid.UUID{}})
		},
	} {
		t.Run(name, func(t *testing.T) {
			a := newApp(t, true)
			s := scene{admin: a.seedAdmin()}
			s.host = a.register(s.admin, "host")
			// Only the role lets the host invite: Manage invites, which a
			// timeout does not take on its own.
			a.sql(`UPDATE roles SET permissions = permissions & ~$1::bigint WHERE is_everyone`, int64(perm.CreateMemberInvites))
			s.role = createRole(t, s.admin, "Hosts", perm.CreateInvites)
			assignRoles(t, s.admin, s.host, s.role)
			guest := a.newGuest(s.host)
			var talk uuid.UUID
			if err := a.db.QueryRow(context.Background(), `SELECT channel_id FROM guest_links`).Scan(&talk); err != nil {
				t.Fatal(err)
			}
			perms := a.router.Hub.Perms
			perms.Invalidate() // newGuest wrote past the server
			there := func() bool {
				p, err := perms.Channel(context.Background(), perm.Subject{ID: guest}, talk)
				if err != nil {
					t.Fatal(err)
				}
				return p != 0
			}
			if !there() {
				t.Fatal("control: the guest is not there to begin with")
			}
			if res := act(s); res.status >= http.StatusMultipleChoices {
				t.Fatalf("%d %s", res.status, res.body)
			}
			if there() {
				t.Error("the guest still holds the Talk")
			}
		})
	}
}

func (a *app) sql(query string, args ...any) {
	a.t.Helper()
	if _, err := a.db.Exec(context.Background(), query, args...); err != nil {
		a.t.Fatalf("%s: %v", query, err)
	}
}
