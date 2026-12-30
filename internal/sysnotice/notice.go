// Package sysnotice is what the server itself tells a member: that the Owner
// looked at activity totals they hide (activity_view.go), and what became of a
// "Who's in?" they asked or said yes to (round.go).
//
// A notice is not a message. It lives in a table of its own that only this
// package writes, there is no route that creates, edits or deletes one, and
// every read is bound to the signed-in member. So nobody can forge a notice,
// the Owner cannot take one back, and private conversations stay closed to
// everybody but their members.
package sysnotice

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/audit"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/push"
)

// KindActivityViewed: the Owner looked at the activity totals the member hides.
const KindActivityViewed = "activity_viewed"

// maxListed is how many notices one answer holds, the newest first. The data
// export has them all.
const maxListed = 200

// Pusher sends the web push of a notice; nil while push is off.
type Pusher interface {
	Direct(ctx context.Context, d push.Direct)
}

// Handler serves a member's notices and the Owner's look at hidden totals.
type Handler struct {
	DB     *db.Pool
	Perms  *perm.Service
	Events events.Publisher
	Audit  *audit.Log
	Push   Pusher

	// looking is held by the look that is on its way (activity_view.go).
	looking sync.Mutex
}

// Notice is one thing the server told the member. It carries no text: the
// client writes the sentence for its kind in the member's language.
type Notice struct {
	ID uuid.UUID `json:"id" format:"uuid"`
	// Kind says what happened: activity_viewed, round_ready (a "Who's in?" the
	// member asked or said yes to takes place) or round_off (it does not). More kinds
	// may follow; a client shows one it does not know without details.
	Kind string `json:"kind" example:"activity_viewed"`
	// ActorName is the username of who did it, never the display name, which is
	// free text; empty once that account was erased. For activity_viewed it is
	// always the Owner, and a client says so beside the name; for a round it is empty.
	ActorName string `json:"actor_name"`
	// Count is how often it happened within ten minutes, LastAt when last.
	Count     int       `json:"count" minimum:"1"`
	CreatedAt time.Time `json:"created_at" format:"date-time"`
	LastAt    time.Time `json:"last_at" format:"date-time"`
	Read      bool      `json:"read"`
	// ChannelID and MessageID lead to the message a round_ready or round_off is
	// about. Left out once it was deleted, for a member who can no longer view
	// the channel, and for every other kind.
	ChannelID *uuid.UUID `json:"channel_id,omitempty" binding:"optional" format:"uuid"`
	MessageID *uuid.UUID `json:"message_id,omitempty" binding:"optional" format:"uuid"`
}

// List is the answer of GET /api/me/system-notices.
type List struct {
	// Items are the newest 200 notices, the latest first.
	Items []Notice `json:"items"`
	// Unread counts the notices the member has not marked as read.
	Unread int `json:"unread" minimum:"0"`
}

// ReadInput is the body of POST /api/me/system-notices/read.
type ReadInput struct {
	// Until is last_at of the newest notice the member saw: one that arrived
	// after it stays unread.
	Until time.Time `json:"until" format:"date-time"`
}

// Mount registers the member's own routes (RequireUser must already apply).
func (h *Handler) Mount(r chi.Router) {
	r.Get("/me/system-notices", httpx.Handle(h.list))
	r.Post("/me/system-notices/read", httpx.Handle(h.markRead))
}

// list handles GET /api/me/system-notices.
//
// @Summary List what the system told the caller
// @Description The caller's own notices from the server, the latest first (at most 200), and how many are unread. Kind `activity_viewed`: the Owner looked at the activity totals the caller hides; `count` says how often within ten minutes. Kinds `round_ready` and `round_off`: a "Who's in?" the caller asked or said yes to takes place, or does not. Notices cannot be answered, edited or deleted by anybody. Nobody can read another member's.
// @ID listSystemNotices
// @Tags Users
// @Produce json
// @Security cookieAuth
// @Success 200 {object} List "Notices."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/me/system-notices [get]
func (h *Handler) list(w http.ResponseWriter, r *http.Request) error {
	user := auth.UserFrom(r.Context())
	out, err := listFor(r.Context(), h.DB, user.ID)
	if err != nil {
		return err
	}
	if err := h.dropHidden(r.Context(), user.Subject(), out.Items); err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func listFor(ctx context.Context, q db.Querier, user uuid.UUID) (List, error) {
	out := List{Items: []Notice{}}
	rows, err := q.Query(ctx, `SELECT n.id, n.kind, n.actor_name, n.count, n.created_at, n.last_at, n.read_at IS NOT NULL,
		       CASE WHEN r.message_id IS NOT NULL THEN r.channel_id END, r.message_id
		FROM system_notices n LEFT JOIN rounds r ON r.id = n.round_id
		WHERE n.user_id = $1 ORDER BY n.last_at DESC, n.id LIMIT $2`, user, maxListed)
	if err != nil {
		return List{}, fmt.Errorf("list system notices: %w", err)
	}
	if out.Items, err = pgx.AppendRows(out.Items, rows, pgx.RowToStructByPos[Notice]); err != nil {
		return List{}, fmt.Errorf("list system notices: %w", err)
	}
	if err := q.QueryRow(ctx, `SELECT COUNT(*) FROM system_notices WHERE user_id = $1 AND read_at IS NULL`, user).Scan(&out.Unread); err != nil {
		return List{}, fmt.Errorf("count unread system notices: %w", err)
	}
	return out, nil
}

// dropHidden takes the way to a message out of the notices whose channel the
// member can no longer view.
func (h *Handler) dropHidden(ctx context.Context, user perm.Subject, items []Notice) error {
	if !slices.ContainsFunc(items, func(n Notice) bool { return n.ChannelID != nil }) {
		return nil
	}
	snap, err := h.Perms.Snapshot(ctx)
	if err != nil {
		return fmt.Errorf("load permissions for system notices: %w", err)
	}
	for i, n := range items {
		if n.ChannelID != nil && !snap.Channel(user, *n.ChannelID).Has(perm.ViewChannel) {
			items[i].ChannelID, items[i].MessageID = nil, nil
		}
	}
	return nil
}

// markRead handles POST /api/me/system-notices/read.
//
// @Summary Mark the system's notices as read
// @Description Marks the caller's notices up to `until` (`last_at` of the newest one seen) as read; a later one stays unread. Tells the caller's other sessions (system_notices_changed).
// @ID readSystemNotices
// @Tags Users
// @Accept json
// @Produce json
// @Security cookieAuth
// @Param body body ReadInput true "Up to when."
// @Success 200 {object} List "Notices."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, bad IDs or failed validation."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/me/system-notices/read [post]
func (h *Handler) markRead(w http.ResponseWriter, r *http.Request) error {
	var in ReadInput
	if err := httpx.DecodeJSON(r, &in); err != nil {
		return err
	}
	user := auth.UserFrom(r.Context()).ID
	tag, err := h.DB.Exec(r.Context(), `UPDATE system_notices SET read_at = NOW() WHERE user_id = $1 AND read_at IS NULL AND last_at <= $2`, user, in.Until)
	if err != nil {
		return fmt.Errorf("mark system notices read: %w", err)
	}
	if tag.RowsAffected() > 0 {
		h.tell(user)
	}
	return h.list(w, r)
}

// tell has the member's own sessions fetch their notices again.
func (h *Handler) tell(user uuid.UUID) {
	if h.Events != nil {
		h.Events.SendToUsers([]uuid.UUID{user}, wire.SystemNoticesChanged{})
	}
}
