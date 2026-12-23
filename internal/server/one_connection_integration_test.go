//go:build integration

package server

import (
	"context"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v3/internal/perm"
)

// leaveOneConnection takes every connection of the pool but one, until the
// test ends: a request that needs a second one while it holds the first is
// never served.
func leaveOneConnection(t *testing.T, a *app) {
	t.Helper()
	for range a.db.Config().MaxConns - 1 {
		conn, err := a.db.Acquire(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(conn.Release)
	}
}

// Every outcome of a Talk removal needs one database connection at a time.
func TestTalkRemovalWorksWithOneFreeConnection(t *testing.T) {
	a := newApp(t, true)
	owner := a.seedAdmin()
	mod := a.register(owner, "mod")
	nobody := a.register(owner, "nobody")
	max := a.register(owner, "max")
	assignRoles(t, owner, mod, createRole(t, owner, "Mods", perm.DisconnectMembers))
	talk := a.createChannel(owner, "Lobby", "voice")
	watcher := owner.dialLiveWS(a.origin())
	conn := joinTalk(t, a, watcher, max, talk)
	kick := "/api/admin/users/" + max.user.ID.String() + "/kick"

	leaveOneConnection(t, a)
	wantStatus(t, "without the permission", nobody.post(disconnectURL(talk, max), nil), http.StatusForbidden)
	wantStatus(t, "own seat, without the permission", nobody.post(disconnectURL(talk, nobody), nil), http.StatusForbidden)
	wantStatus(t, "unknown Talk", nobody.post(disconnectURL(uuid.New(), nobody), nil), http.StatusNotFound)
	if _, ok := conn.expect("voice_kicked", none); ok {
		t.Fatal("removed without the permission")
	}
	wantStatus(t, "from one Talk", mod.post(disconnectURL(talk, max), nil), http.StatusNoContent)
	if _, ok := conn.expect("voice_kicked", soon); !ok {
		t.Fatal("the removal did not arrive")
	}
	joinTalk(t, a, watcher, max, talk)
	wantStatus(t, "from every Talk", mod.post(kick, nil), http.StatusNoContent)
	wantStatus(t, "nobody left to remove", mod.post(kick, nil), http.StatusBadRequest)
}
