package memberadmin

import (
	"context"
	"errors"
	"log/slog"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/mnema-xyz/talk/v4/internal/auth"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/audit"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// kickUser handles POST /api/admin/users/{id}/kick.
//
// @Summary Remove a user from voice
// @Description 400 when the user is not in a Talk the caller may moderate (View channels and Disconnect members in that Talk; a Talk they may not moderate answers the same). Requires the Disconnect members permission (403 otherwise); members whose highest role is not below the caller's cannot be targeted, and the Owner cannot be removed (400).
// @ID kickUserFromVoice
// @Tags Admin
// @Produce json
// @Security cookieAuth
// @Param id path string true "User ID." Format(uuid)
// @Success 204 "Success, no content."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, bad IDs or failed validation."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: missing the Disconnect members permission, or the member's highest role is not below yours, or cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: the resource, or the route, does not exist."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/admin/users/{id}/kick [post]
func (h *API) kickUser(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.PathUUID(r, "id")
	if err != nil {
		return err
	}
	// The target and the Talks are judged on the state read under the
	// permission lock, like every other moderation action.
	state, err := h.ModeratedState(r, id)
	if err != nil {
		return h.finishTalkKick(w, err, false)
	}
	return h.finishTalkKick(w, nil, h.kickUserFromVoice(r, state, id, uuid.Nil))
}

// finishTalkKick maps the outcome of a Talk kick to the response.
func (h *API) finishTalkKick(w http.ResponseWriter, err error, kicked bool) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return httpx.ErrNotFound("user not found")
	}
	if err != nil {
		return err
	}
	if !kicked {
		return httpx.ErrInvalidInput("user is not in a Talk")
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// disconnectFromTalk handles POST /api/channels/{id}/voice/{userID}/disconnect.
//
// @Summary Disconnect a member from a Talk
// @Description Needs View channel and Disconnect members in this Talk: granted server-wide by a role, it works in every Talk; granted or denied by a role or member overwrite on the Talk or its category, only there. Members whose highest role is not below the caller's cannot be targeted, and the Owner cannot be removed (400). 400 also when the member is not in this Talk. Recorded in the audit log as voice.disconnect, read only by auditors who can view the Talk; a removal from a conversation's call Talk is not recorded.
// @ID disconnectFromTalk
// @Tags Channels
// @Produce json
// @Security cookieAuth
// @Param id path string true "Talk ID." Format(uuid)
// @Param userID path string true "User ID." Format(uuid)
// @Success 204 "Success, no content."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): bad IDs, or the member is not in this Talk."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: missing the Disconnect members permission in this Talk, or the member's highest role is not below yours, or cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: the Talk or the user does not exist, or the Talk is hidden from the caller."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/channels/{id}/voice/{userID}/disconnect [post]
func (h *API) disconnectFromTalk(w http.ResponseWriter, r *http.Request) error {
	ch, err := httpx.PathUUID(r, "id")
	if err != nil {
		return err
	}
	id, err := httpx.PathUUID(r, "userID")
	if err != nil {
		return err
	}
	ctx := r.Context()
	actor := auth.UserFrom(ctx).Subject()
	// Refused before anything is said about who sits in the Talk, and before
	// the permission lock is asked for.
	if err := h.Perms.RequireChannel(ctx, actor, ch, talkKickNeeds); err != nil {
		return err
	}
	// Decided before the removal, while the Talk exists: a call Talk left
	// empty may be deleted by the time the entry is written. Which kind a Talk
	// is never changes.
	audited := auditableTalk(ctx, h.Sessions.DB, ch)
	state, err := h.ModeratedState(r, id)
	if err != nil {
		return h.finishTalkKick(w, err, false)
	}
	// Asked again on the locked state: the permission may be gone by now.
	if err := denyTalkKick(state, actor, ch); err != nil {
		return err
	}
	kicked := h.kickUserFromVoice(r, state, id, ch)
	if kicked && audited {
		h.auditTalkRemoval(r, id, ch)
	}
	return h.finishTalkKick(w, nil, kicked)
}

// talkKickNeeds is what removing somebody from a Talk takes in that Talk.
const talkKickNeeds = perm.ViewChannel | perm.DisconnectMembers

// denyTalkKick is Perms.RequireChannel on a state the caller already has.
func denyTalkKick(state *perm.Snapshot, actor perm.Subject, ch uuid.UUID) error {
	return state.DenyIn(actor, ch, state.Channel(actor, ch), talkKickNeeds)
}

// auditableTalk says whether a removal from the Talk may be audited. A
// conversation's call Talk is not audited at all, not even for the Owner
// (doc/talks.md: who called whom). A Talk that is gone may have been a
// conversation's, and one whose kind cannot be told may be one: neither is
// audited (fail closed, as for voice.join; see talks.IsDMTalk).
func auditableTalk(ctx context.Context, q db.Querier, ch uuid.UUID) bool {
	var public bool
	err := q.QueryRow(ctx, `SELECT dm_id IS NULL FROM channels WHERE id = $1`, ch).Scan(&public)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		slog.Warn("audit log: Talk removal not recorded, DM lookup failed", "channel", ch, "err", err)
	}
	return err == nil && public
}

// auditTalkRemoval records a removal from one Talk. Outside the admin area, so
// the audit middleware does not see it. It says who was in which Talk, so it
// is a voice.* entry with its Talk as the channel: auditors who cannot view
// the Talk do not read it, like voice.join (H-L6-03); user.talk_kick is the
// admin-wide kick's. The caller asks auditableTalk first.
func (h *API) auditTalkRemoval(r *http.Request, id, ch uuid.UUID) {
	ctx := r.Context()
	e := audit.Entry{Action: "voice.disconnect", TargetType: "user", TargetID: id.String(), ChannelID: &ch, Details: map[string]any{"channel_id": ch.String()}}
	if u, err := auth.GetUser(ctx, h.Sessions.DB, id); err == nil {
		e.TargetName = u.Username
	}
	h.Audit.RecordOrLog(ctx, e)
}

// kickUserFromVoice removes id from the Talks the caller may moderate in the
// given permission state; with only set, from that Talk alone. It runs after
// the permission lock is released: ending a seat writes voice time and tells
// every client, both of which need the database. A Talk newer than the state is
// skipped, for the Owner too: nothing was decided about it.
func (h *API) kickUserFromVoice(r *http.Request, state *perm.Snapshot, id, only uuid.UUID) bool {
	if h.Live == nil {
		return false
	}
	actor := auth.UserFrom(r.Context()).Subject()
	kicked := false
	for _, ch := range h.Live.VoiceChannels(id) {
		if only != uuid.Nil && ch != only {
			continue
		}
		if !state.KnowsChannel(ch) || denyTalkKick(state, actor, ch) != nil {
			continue
		}
		if h.OnRemoved != nil { // before the notice: a guest's page could answer that by signing up
			h.OnRemoved(id)
		}
		h.Live.KickFromChannel(id, ch)
		kicked = true
	}
	return kicked
}

// MountAuthenticated registers the one voice-admin route that lives beside the
// Talk routes, not under /admin: it needs a session, and the permission is
// checked per Talk.
func (h *API) MountAuthenticated(r chi.Router) {
	r.Post("/channels/{id}/voice/{userID}/disconnect", httpx.Handle(h.disconnectFromTalk))
	h.mountMemberInvites(r)
}
