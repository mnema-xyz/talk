package talknotice

import (
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/communityevents/recurrence"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// ChangesPerMinute is how many changes of bells and switch one member may make
// per minute.
const ChangesPerMinute = 30

// Settings is the member's own side of the Talk notices.
type Settings struct {
	// MayBeNamed says whether others may be told when the member waits in a
	// Talk.
	MayBeNamed bool `json:"may_be_named"`
	// QuietFrom is the start of quiet hours in minutes after midnight (0..1439).
	QuietFrom int `json:"quiet_from"`
	// QuietTo is the end of quiet hours in minutes after midnight (0..1439).
	QuietTo int `json:"quiet_to"`
	// Bells are the Talks the member is told about.
	Bells []uuid.UUID `json:"bells" format:"uuid"`
}

// SettingsInput is the body of PUT /api/me/talk-notices.
type SettingsInput struct {
	MayBeNamed *bool   `json:"may_be_named" binding:"optional"`
	QuietFrom  *int    `json:"quiet_from" binding:"optional"`
	QuietTo    *int    `json:"quiet_to" binding:"optional"`
	TimeZone   *string `json:"time_zone" binding:"optional"`
}

// BellInput is the body of PUT /api/channels/{id}/talk-notice.
type BellInput struct {
	// TimeZone is the member's IANA zone, for the quiet hours of their notices.
	TimeZone string `json:"time_zone"`
}

// API serves a member's bells and switch. Limit may be nil, and then changes
// are not rate limited.
type API struct {
	DB    *db.Pool
	Perms *perm.Service
	Limit *httpx.RateLimiter
}

// Mount registers the member's routes (RequireUser must already apply).
func (a API) Mount(r chi.Router) {
	r.Group(func(g chi.Router) {
		g.Use(whileOpen)
		g.Get("/me/talk-notices", httpx.Handle(a.get))
		changes := chi.Router(g)
		if a.Limit != nil {
			changes = g.With(a.Limit.By(auth.UserKey))
		}
		changes.Put("/me/talk-notices", httpx.Handle(a.put))
		changes.Put("/channels/{id}/talk-notice", httpx.Handle(a.ring))
		changes.Delete("/channels/{id}/talk-notice", httpx.Handle(a.silence))
	})
}

func whileOpen(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isOpen() {
			httpx.WriteError(w, httpx.ErrNotFound("route not found"))
			return
		}
		next.ServeHTTP(w, r)
	})
}

// HideWhileShut answers like an unknown /api route for the Talk notice paths
// while the feature is shut, before authentication and before chi's method
// matching (so unauthenticated callers and unregistered methods get 404
// instead of 401 or 405).
func HideWhileShut(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isOpen() && isNoticePath(r.URL.Path) {
			httpx.WriteError(w, httpx.ErrNotFound("route not found"))
			return
		}
		next.ServeHTTP(w, r)
	})
}

func isNoticePath(path string) bool {
	if path == "/api/me/talk-notices" {
		return true
	}
	rest, ok := strings.CutPrefix(path, "/api/channels/")
	if !ok {
		return false
	}
	seg, ok := strings.CutSuffix(rest, "/talk-notice")
	return ok && seg != "" && !strings.ContainsRune(seg, '/')
}

// get handles GET /api/me/talk-notices.
//
// @Summary Get the caller's Talk bells
// @Description Whether others may be told that the caller waits in a Talk, and the Talks the caller can see whose bell is on. Not available yet: the answer is 404 until the feature is released.
// @ID getTalkNotices
// @Tags Users
// @Produce json
// @Security cookieAuth
// @Success 200 {object} Settings "The caller's settings."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: the resource, or the route, does not exist."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/me/talk-notices [get]
func (a API) get(w http.ResponseWriter, r *http.Request) error {
	user := auth.UserFrom(r.Context())
	out, err := loadSettings(r.Context(), a.DB, user.ID)
	if err != nil {
		return err
	}
	snap, err := a.Perms.Snapshot(r.Context())
	if err != nil {
		return err
	}
	seen := out.Bells[:0]
	for _, id := range out.Bells {
		if snap.Channel(user.Subject(), id).Has(perm.ViewChannel) {
			seen = append(seen, id)
		}
	}
	out.Bells = seen
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

// put handles PUT /api/me/talk-notices.
//
// @Summary Say whether others may be told the caller is waiting
// @Description On until the caller switches it off. Off: the caller is not named, not counted and starts no notice. Not available yet: the answer is 404 until the feature is released.
// @ID updateTalkNotices
// @Tags Users
// @Accept json
// @Security cookieAuth
// @Param body body SettingsInput true "The switch."
// @Success 204 "Saved."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, bad IDs or failed validation."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: the resource, or the route, does not exist."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/me/talk-notices [put]
func (a API) put(w http.ResponseWriter, r *http.Request) error {
	var in SettingsInput
	if err := httpx.DecodeJSON(r, &in); err != nil {
		return err
	}
	if err := validateSettingsInput(in); err != nil {
		return err
	}
	if err := saveSettings(r.Context(), a.DB, auth.UserFrom(r.Context()).ID, in); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func validateSettingsInput(in SettingsInput) error {
	if in.MayBeNamed == nil && in.QuietFrom == nil && in.QuietTo == nil {
		return httpx.ErrInvalidInput("no fields to update")
	}
	if (in.QuietFrom == nil) != (in.QuietTo == nil) {
		return httpx.ErrInvalidInput("quiet_from and quiet_to must be set together")
	}
	if in.QuietFrom != nil && (*in.QuietFrom < 0 || *in.QuietFrom >= minutesPerDay || *in.QuietTo < 0 || *in.QuietTo >= minutesPerDay) {
		return httpx.ErrInvalidInput("quiet hours must be between 0 and 1439 minutes")
	}
	if in.TimeZone != nil {
		if *in.TimeZone == "" {
			return httpx.ErrInvalidInput("time_zone is required")
		}
		if _, err := recurrence.LoadZone(*in.TimeZone); err != nil {
			return err
		}
	}
	return nil
}

// ring handles PUT /api/channels/{id}/talk-notice.
//
// @Summary Turn the bell of a Talk on
// @Description The caller asks to be told when somebody waits in the Talk. Needs View channel and Connect. A temporary Talk and a conversation's Talk have no bell; a lobby's bell stands for the Talks it opens. At most 20 bells. Not available yet: the answer is 404 until the feature is released.
// @ID ringTalkBell
// @Tags Channels
// @Accept json
// @Security cookieAuth
// @Param id path string true "Channel ID." Format(uuid)
// @Param body body BellInput true "The caller's time zone."
// @Success 204 "The bell is on."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, bad IDs or failed validation."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: the caller may not connect to the Talk."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: the resource, or the route, does not exist."
// @Failure 409 {object} httpx.ErrorResponse "CONFLICT: too many bells are on."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/channels/{id}/talk-notice [put]
func (a API) ring(w http.ResponseWriter, r *http.Request) error {
	channel, err := a.talk(r, perm.ViewChannel|perm.Connect)
	if err != nil {
		return err
	}
	var in BellInput
	if err := httpx.DecodeJSON(r, &in); err != nil {
		return err
	}
	if in.TimeZone == "" { // to LoadZone that is UTC
		return httpx.ErrInvalidInput("time_zone is required")
	}
	if _, err := recurrence.LoadZone(in.TimeZone); err != nil {
		return err
	}
	snap, err := a.Perms.Snapshot(r.Context())
	if err != nil {
		return err
	}
	user := auth.UserFrom(r.Context())
	seen := func(id uuid.UUID) bool { return snap.Channel(user.Subject(), id).Has(perm.ViewChannel) }
	if err := ringBell(r.Context(), a.DB, user.ID, channel, in.TimeZone, seen); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// silence handles DELETE /api/channels/{id}/talk-notice.
//
// @Summary Turn the bell of a Talk off
// @Description Idempotent. Not available yet: the answer is 404 until the feature is released.
// @ID silenceTalkBell
// @Tags Channels
// @Security cookieAuth
// @Param id path string true "Channel ID." Format(uuid)
// @Success 204 "The bell is off."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, bad IDs or failed validation."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: the resource, or the route, does not exist."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/channels/{id}/talk-notice [delete]
func (a API) silence(w http.ResponseWriter, r *http.Request) error {
	channel, err := a.talk(r, perm.ViewChannel)
	if err != nil {
		return err
	}
	if err := silenceBell(r.Context(), a.DB, auth.UserFrom(r.Context()).ID, channel); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// talk reads the Talk a bell route names and checks that the caller holds need
// there. A channel they cannot see, and one without a bell, do not exist.
func (a API) talk(r *http.Request, need perm.Set) (uuid.UUID, error) {
	channel, err := httpx.PathUUID(r, "id")
	if err != nil {
		return uuid.Nil, err
	}
	sub := auth.UserFrom(r.Context()).Subject()
	if err := a.Perms.RequireChannel(r.Context(), sub, channel, perm.ViewChannel); err != nil {
		return uuid.Nil, err
	}
	ok, err := hasOwnBell(r.Context(), a.DB, channel)
	if err != nil {
		return uuid.Nil, err
	}
	if !ok {
		return uuid.Nil, errTalkNotFound
	}
	return channel, a.Perms.RequireChannel(r.Context(), sub, channel, need)
}
