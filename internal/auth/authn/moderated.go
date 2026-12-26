package authn

import (
	"net/http"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// Moderated runs fn on the member a moderation action aims at, after checking
// that the caller may act on them. The check and fn run in one transaction
// under the permission lock, on the state as it is inside it: a concurrent
// role change cannot move the target out of reach (or the caller down) between
// the check and the write.
//
// fn uses q for everything it asks the database and does nothing slow: it
// holds the lock every moderation action and role change waits for, and one of
// the pool's few connections. A second connection taken inside fn can be one
// that only becomes free when fn returns.
func (h *Handler) Moderated(r *http.Request, id uuid.UUID, fn func(q db.Querier) error) error {
	return h.moderated(r, id, func(q db.Querier, _ *perm.Snapshot) error { return fn(q) })
}

// ModeratedState is Moderated for an action that writes nothing to the
// database: it makes the same check and returns the permission state it was
// made on, for the caller to decide the rest and act after the lock.
func (h *Handler) ModeratedState(r *http.Request, id uuid.UUID) (*perm.Snapshot, error) {
	var state *perm.Snapshot
	err := h.moderated(r, id, func(_ db.Querier, snap *perm.Snapshot) error {
		state = snap
		return nil
	})
	return state, err
}

func (h *Handler) moderated(r *http.Request, id uuid.UUID, fn func(q db.Querier, snap *perm.Snapshot) error) error {
	ctx := r.Context()
	actor := auth.UserFrom(ctx)
	if err := auth.RefuseDeleted(ctx, h.Sessions.DB, id); err != nil {
		return err
	}
	return h.Perms.Locked(ctx, actor.Subject(), func(tx pgx.Tx, snap *perm.Snapshot) error {
		target, err := auth.GetUser(ctx, tx, id)
		if err != nil {
			return err
		}
		if err := checkTarget(snap, actor, target); err != nil {
			return err
		}
		return fn(tx, snap)
	})
}

// checkTarget: never the Owner, only members below the caller's highest role.
func checkTarget(snap *perm.Snapshot, actor, target *auth.User) error {
	if target.IsAdmin() {
		return auth.ErrOwnerAction
	}
	if actor == nil {
		return auth.ErrNoSession
	}
	if actor.IsAdmin() {
		return nil
	}
	return snap.CanModerate(actor.Subject(), target.Subject())
}
