package dm

import (
	"context"
	"fmt"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/activity"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
)

// PrivacyChangesPerMinute caps how often a member may save their privacy
// settings: showing or hiding the activity makes every open client read the
// member list again.
const PrivacyChangesPerMinute = 20

func (a *API) mountPrivacy(r chi.Router) {
	r.Get("/users/me/privacy", httpx.Handle(a.getPrivacy))
	if a.PrivacyLimit != nil {
		r = r.With(a.PrivacyLimit.By(auth.UserKey))
	}
	r.Put("/users/me/privacy", httpx.Handle(a.setPrivacy))
}

// Privacy are the caller's choices about what others may do and see.
type Privacy struct {
	// DMPolicy is everyone (the default) or nobody. It only decides who can
	// start a conversation with the caller or add them to a group; existing
	// conversations go on.
	DMPolicy string `json:"dm_policy" enums:"everyone,nobody"`
	// HideActivity keeps the caller's activity totals (voice_seconds and
	// message_count) from everybody else, the Owner and moderators included.
	// Off by default. The caller still gets their own.
	HideActivity bool `json:"hide_activity"`
}

// PrivacyInput is the body of PUT /api/users/me/privacy; what is left out stays
// as it is.
type PrivacyInput struct {
	// DMPolicy is everyone or nobody.
	DMPolicy *string `json:"dm_policy" binding:"optional" enums:"everyone,nobody"`
	// HideActivity keeps the caller's activity totals from everybody else.
	HideActivity *bool `json:"hide_activity" binding:"optional" extensions:"x-nullable"`
}

// getPrivacy handles GET /api/users/me/privacy.
//
// @Summary Read the privacy settings
// @Description Who may start direct messages with the caller, and whether the caller's activity totals are kept from other members.
// @ID getPrivacy
// @Tags Users
// @Produce json
// @Security cookieAuth
// @Success 200 {object} dm.Privacy "The settings."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/users/me/privacy [get]
func (a *API) getPrivacy(w http.ResponseWriter, r *http.Request) error {
	privacy, err := readPrivacy(r.Context(), a.DB, auth.UserFrom(r.Context()).ID)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, privacy)
	return nil
}

// setPrivacy handles PUT /api/users/me/privacy.
//
// @Summary Set the privacy settings
// @Description Sets who may start direct messages with the caller (everyone or nobody) and whether their activity totals (voice_seconds, message_count) are kept from everybody else. A field that is left out stays as it is. Showing or hiding the totals broadcasts member_stats_changed, which names nobody. At most 20 changes per minute and member.
// @ID setPrivacy
// @Tags Users
// @Accept json
// @Produce json
// @Security cookieAuth
// @Param request body dm.PrivacyInput true "Request body."
// @Success 200 {object} dm.Privacy "The settings."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, bad IDs or failed validation."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/users/me/privacy [put]
func (a *API) setPrivacy(w http.ResponseWriter, r *http.Request) error {
	var in PrivacyInput
	if err := httpx.DecodeJSON(r, &in); err != nil {
		return err
	}
	var out Privacy
	var statsChanged bool
	err := pgx.BeginFunc(r.Context(), a.DB, func(tx pgx.Tx) (err error) {
		out, statsChanged, err = writePrivacy(r.Context(), tx, auth.UserFrom(r.Context()).ID, in)
		return err
	})
	if err != nil {
		return err
	}
	if statsChanged && a.Events != nil {
		a.Events.Broadcast(wire.MemberStatsChanged{})
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func readPrivacy(ctx context.Context, q db.Querier, user uuid.UUID) (Privacy, error) {
	policy, err := GetDMPolicy(ctx, q, user)
	if err != nil {
		return Privacy{}, fmt.Errorf("read privacy settings: %w", err)
	}
	hidden, err := activity.Hidden(ctx, q, user)
	if err != nil {
		return Privacy{}, fmt.Errorf("read privacy settings: %w", err)
	}
	return Privacy{DMPolicy: policy, HideActivity: hidden}, nil
}

// writePrivacy stores what in names and returns the settings that hold now and
// whether others see the member's totals differently from before.
func writePrivacy(ctx context.Context, q db.Querier, user uuid.UUID, in PrivacyInput) (out Privacy, statsChanged bool, err error) {
	if in.DMPolicy != nil {
		if err := SetDMPolicy(ctx, q, user, *in.DMPolicy); err != nil {
			return Privacy{}, false, err
		}
	}
	if in.HideActivity != nil {
		if statsChanged, err = activity.SetHidden(ctx, q, user, *in.HideActivity); err != nil {
			return Privacy{}, false, fmt.Errorf("write privacy settings: %w", err)
		}
	}
	out, err = readPrivacy(ctx, q, user)
	return out, statsChanged, err
}

// DMPolicy values.
const (
	DMPolicyEveryone = "everyone"
	DMPolicyNobody   = "nobody"
)

// GetDMPolicy returns who may start direct messages with the member.
func GetDMPolicy(ctx context.Context, q db.Querier, user uuid.UUID) (string, error) {
	var policy string
	err := q.QueryRow(ctx, `SELECT dm_policy FROM users WHERE id = $1`, user).Scan(&policy)
	return policy, err
}

// SetDMPolicy stores who may start direct messages with the member.
func SetDMPolicy(ctx context.Context, q db.Querier, user uuid.UUID, policy string) error {
	if policy != DMPolicyEveryone && policy != DMPolicyNobody {
		return httpx.ErrInvalidInput("dm_policy must be everyone or nobody")
	}
	_, err := q.Exec(ctx, `UPDATE users SET dm_policy = $2 WHERE id = $1`, user, policy)
	return err
}
