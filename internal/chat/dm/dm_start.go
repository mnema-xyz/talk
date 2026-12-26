package dm

import (
	"context"
	"net/http"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
)

// AllowDMStart applies the per-member rate limit the POST /api/dms route has
// as middleware, for callers that are not that route (the /msg command).
func (a *API) AllowDMStart(r *http.Request) error {
	if a.DMLimit == nil {
		return nil
	}
	if ok, _ := a.DMLimit.Allow(auth.UserKey(r)); !ok {
		return httpx.ErrRateLimited()
	}
	return nil
}

// StartDM opens the conversation between the caller and the others, or finds
// the existing one with a single other member, and announces a new one. The
// REST route and the /msg slash command both run it, so the permission, the
// community switch, the blocks and dm_policy of the others, the limits and the
// one refusal text are the same.
func (a *API) StartDM(r *http.Request, others []uuid.UUID) (dm DirectMessage, created bool, err error) {
	if err := a.canStartDMs(r); err != nil {
		return dm, false, err
	}
	me := auth.UserFrom(r.Context())
	var dms []DirectMessage
	load := func(tx pgx.Tx, id uuid.UUID) (err error) {
		dms, err = ListDMs(r.Context(), tx, me.ID, &id)
		return err
	}
	if _, created, err = CreateDM(r.Context(), a.DB, NewDM{Creator: me.ID, Others: others, Load: load}); err != nil {
		return dm, false, err
	}
	if dm, err = a.firstDM(r, dms); err != nil {
		return dm, false, err
	}
	if created {
		a.Guard.Perms.Invalidate()
		a.announceDM(dm)
	}
	return dm, created, nil
}

// checkDMStart applies the limits of the starter and the rules about the
// others, in the transaction that creates the conversation.
func checkDMStart(ctx context.Context, tx pgx.Tx, nd NewDM, group bool) error {
	var today, groups, eligible int
	err := tx.QueryRow(ctx, `
		SELECT (SELECT COUNT(*) FROM channels WHERE type = 'dm' AND dm_created_by = $2 AND created_at > NOW() - INTERVAL '24 hours'),
		       (SELECT COUNT(*) FROM dm_members gm JOIN channels gc ON gc.id = gm.channel_id WHERE gm.user_id = $2 AND gc.dm_key IS NULL),
		       (`+eligibleSQL+`)`, nd.Others, nd.Creator, MaxGroupDMsPerMember, group).Scan(&today, &groups, &eligible)
	if err != nil {
		return err
	}
	switch {
	case eligible != len(nd.Others):
		return ErrDMStart
	case today >= MaxNewDMsPerDay:
		return errDMDayLimit
	case group && groups >= MaxGroupDMsPerMember:
		return errDMGroupLimit
	}
	if group {
		// The members of a new group are additions like those of AddDMMember.
		return checkAddBudget(ctx, tx, nd.Creator, len(nd.Others))
	}
	return nil
}
