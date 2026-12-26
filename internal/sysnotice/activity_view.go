package sysnotice

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/activity"
	"github.com/mnema-xyz/talk/v4/internal/audit"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/push"
)

// ViewsPerHour is how often the Owner may look at the hidden totals of one
// member within an hour, so that looking cannot be used to flood somebody.
const ViewsPerHour = 10

// ActionActivityView is the audit entry of a look. Only the Owner may read it
// (audit.VisOwner): it says that the member hides their totals.
const ActionActivityView = "user.activity_view"

var (
	errNoSuchMember = httpx.ErrNotFound("user not found")
	errStatsOff     = httpx.ErrConflict("this community shows no activity totals")
	errCannotSignIn = httpx.ErrConflict("this member cannot sign in and would not be told")
	errNotHidden    = httpx.ErrConflict("the member does not hide their activity totals")
	errViewBusy     = httpx.NewAPIError(http.StatusTooManyRequests, httpx.CodeRateLimited, "another look is still on its way: try again in a moment")
	errViewLimit    = httpx.NewAPIError(http.StatusTooManyRequests, httpx.CodeRateLimited, "too many looks at this member: try again later")
)

// ActivityView is the answer to one look at hidden totals.
type ActivityView struct {
	VoiceSeconds int64 `json:"voice_seconds"`
	MessageCount int64 `json:"message_count"`
}

// MountAdmin registers the Owner's route.
func (h *Handler) MountAdmin(r chi.Router) {
	r.With(auth.RequireOwner).Post("/users/{id}/activity-view", httpx.Handle(h.viewActivity))
}

// viewActivity handles POST /api/admin/users/{id}/activity-view.
//
// @Summary Look at the activity totals a member hides
// @Description Owner only, whatever roles the caller holds. Answers the totals once and tells the member: the notice to them, the audit entry (readable by the Owner only) and the read are one transaction, so without the notice there are no totals. Nothing stays unlocked: every look is a new call and a new notice; looks within ten minutes share one that says how often. One look at a time, at most 10 per hour and member (429). Answers 409 while the community shows no totals, while the account is disabled or banned (the member could not read the notice) or when the member does not hide theirs (they are on the profile then, or there are none yet); nobody is told then.
// @ID viewHiddenActivity
// @Tags Admin
// @Produce json
// @Security cookieAuth
// @Param id path string true "User ID." Format(uuid)
// @Success 200 {object} ActivityView "The totals."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, bad IDs or failed validation."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: only the Owner may do this, or cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: the resource, or the route, does not exist."
// @Failure 409 {object} httpx.ErrorResponse "CONFLICT: the community shows no totals, the member cannot sign in, or does not hide theirs."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/admin/users/{id}/activity-view [post]
func (h *Handler) viewActivity(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.PathUUID(r, "id")
	if err != nil {
		return err
	}
	view, notice, err := h.lookOnce(r.Context(), auth.UserFrom(r.Context()), id)
	switch {
	case errors.Is(err, errViewBusy):
		w.Header().Set("Retry-After", "1")
	case errors.Is(err, errViewLimit):
		w.Header().Set("Retry-After", "600")
	}
	if err != nil {
		return err
	}
	h.tell(id)
	if h.Push != nil {
		h.Push.Direct(context.WithoutCancel(r.Context()), push.Direct{User: id, Kind: push.DirectSystemNotice, ID: notice})
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, view)
	return nil
}

// lookLimit is how long one look may take, waiting for the member's row
// included.
const lookLimit = 10 * time.Second

// lookOnce runs one look in a transaction of its own and hands out the totals
// after the commit. There is one Owner, and one look at a time: a second one is
// refused at once instead of waiting for the member's row with a database
// connection in hand, so any number of them leaves the others to everybody
// else.
func (h *Handler) lookOnce(ctx context.Context, owner *auth.User, id uuid.UUID) (view ActivityView, notice uuid.UUID, err error) {
	if !h.looking.TryLock() {
		return ActivityView{}, uuid.Nil, errViewBusy
	}
	defer h.looking.Unlock()
	ctx, cancel := context.WithTimeout(ctx, lookLimit)
	defer cancel()
	err = pgx.BeginFunc(ctx, h.DB, func(tx pgx.Tx) (err error) {
		view, notice, err = h.look(ctx, tx, owner, id)
		return err
	})
	if err != nil {
		return ActivityView{}, uuid.Nil, err
	}
	return view, notice, nil
}

// look is one look at the hidden totals of a member: it writes the notice and
// the audit entry first and only then returns the totals, all in q's
// transaction. It uses no other connection. The Owner sees every channel, and
// messages in the calls of conversations are not in the counter (migration
// 0098), so nothing has to be taken off the total.
func (h *Handler) look(ctx context.Context, q db.Querier, owner *auth.User, id uuid.UUID) (ActivityView, uuid.UUID, error) {
	var totals activity.Totals
	var username string
	var inactive bool
	// The row lock lines up two looks at one member, so both are counted, and
	// keeps the member from showing their totals halfway through.
	err := q.QueryRow(ctx, `SELECT `+activity.SQLFor("")+`, username, `+auth.InactiveSQL("")+` FROM users
		WHERE id = $1 AND NOT is_bot AND NOT is_guest AND deleted_at IS NULL FOR UPDATE`, id).Scan(append(totals.Targets(), &username, &inactive)...)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return ActivityView{}, uuid.Nil, errNoSuchMember
	case err != nil:
		return ActivityView{}, uuid.Nil, fmt.Errorf("read hidden activity: %w", err)
	case !totals.Enabled:
		return ActivityView{}, uuid.Nil, errStatsOff
	case inactive: // before the next one, so it does not say whether they hide anything
		return ActivityView{}, uuid.Nil, errCannotSignIn
	case !totals.Hidden || id == owner.ID:
		return ActivityView{}, uuid.Nil, errNotHidden
	}
	notice, err := writeActivityViewed(ctx, q, owner, id)
	if err != nil {
		return ActivityView{}, uuid.Nil, err
	}
	if err := h.Audit.RecordTx(ctx, q, audit.Entry{Action: ActionActivityView, TargetType: "user", TargetID: id.String(), TargetName: username}); err != nil {
		return ActivityView{}, uuid.Nil, fmt.Errorf("audit activity view: %w", err)
	}
	return ActivityView{VoiceSeconds: totals.VoiceSeconds, MessageCount: totals.MessageCount}, notice, nil
}

// shareFor is how long looks at one member share a notice, counted from the
// first of them.
const shareFor = 10 * time.Minute

// writeActivityViewed tells the member about one look: it counts up a notice
// of the last ten minutes, unread again, or writes a new one. It names the
// Owner by username: the display name is free text, and the notice speaks with
// the system's voice. The caller holds the lock on the member's row.
func writeActivityViewed(ctx context.Context, q db.Querier, owner *auth.User, member uuid.UUID) (uuid.UUID, error) {
	var recent int
	if err := q.QueryRow(ctx, `SELECT COALESCE(SUM(count), 0) FROM system_notices
		WHERE user_id = $1 AND kind = $2 AND last_at > NOW() - INTERVAL '1 hour'`, member, KindActivityViewed).Scan(&recent); err != nil {
		return uuid.Nil, fmt.Errorf("count activity views: %w", err)
	}
	if recent >= ViewsPerHour {
		return uuid.Nil, errViewLimit
	}
	var id uuid.UUID
	err := q.QueryRow(ctx, `UPDATE system_notices SET count = count + 1, last_at = clock_timestamp(), read_at = NULL
		WHERE id = (SELECT id FROM system_notices WHERE user_id = $1 AND kind = $2 AND actor_id = $3
			AND created_at > NOW() - make_interval(secs => $4) ORDER BY created_at DESC LIMIT 1)
		RETURNING id`, member, KindActivityViewed, owner.ID, shareFor.Seconds()).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		err = q.QueryRow(ctx, `INSERT INTO system_notices (user_id, kind, actor_id, actor_name) VALUES ($1, $2, $3, $4) RETURNING id`,
			member, KindActivityViewed, owner.ID, owner.Username).Scan(&id)
	}
	if err != nil {
		return uuid.Nil, fmt.Errorf("write system notice: %w", err)
	}
	return id, nil
}
