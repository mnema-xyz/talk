package guest

import (
	"net/http"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/raid"
)

// LinkList is the answer of GET /api/me/guest-links: the member's links and
// what the dialog for a new one has to know.
type LinkList struct {
	// Links are the member's own that still let somebody in or have guests
	// inside, newest first.
	Links []Link `json:"links"`
	// MaxLive is how many links of this member may be open at once.
	MaxLive  int      `json:"max_live" minimum:"1"`
	Settings Settings `json:"settings"`
	// SpeakWaitMinutes and WriteWaitMinutes are how long a guest who comes in
	// now waits before they may speak in a Talk and write elsewhere.
	SpeakWaitMinutes int `json:"speak_wait_minutes" minimum:"0"`
	WriteWaitMinutes int `json:"write_wait_minutes" minimum:"0"`
}

// AdminOverview is the answer of GET /api/admin/guests.
type AdminOverview struct {
	Settings Settings `json:"settings"`
	// Pause is on while no guest comes in and no link is made. A lockdown does
	// the same and is not shown here.
	Pause raid.GuestPause `json:"pause"`
	// Links are everybody's that still let somebody in or have guests inside,
	// newest first, without their codes.
	Links []Link `json:"links"`
	// Visits are the guests who are not deleted, inside or gone, newest first,
	// 1000 at most.
	Visits []Visit `json:"visits"`
}

// createLink handles POST /api/guest-links.
//
// @Summary Make a guest link
// @Description Makes a short link through which people without an account come into one Talk and its chat, one text channel or one forum post. Needs View channel, Create invites or Manage invites (the community may limit it to Manage invites), for a Talk also Connect, and for a channel that not every member sees also Manage channels; such a link always asks. Never for a Stage, a lobby or a conversation. A member may have 3 open links (holders of Manage invites 20) and make 10 per hour. A lockdown refuses it (409), and so does a community where new members wait so long that a guest could never take part. The code is only ever shown to the member who made the link. The kinds of links that are not available answer 404; while none is, so does the route.
// @ID createGuestLink
// @Tags Guests
// @Accept json
// @Produce json
// @Security cookieAuth
// @Param request body MakeRequest true "Request body."
// @Success 201 {object} Link "The link, with its code."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, a value out of range, a missing or needless post_id, or a channel that cannot be shared."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: a missing permission, guest links are switched off, or cross-origin request rejected. RULES_NOT_ACCEPTED: accept the community's rules first."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: the channel or post does not exist or the member cannot see it, or this kind of link is not available."
// @Failure 409 {object} httpx.ErrorResponse "CONFLICT: too many open links, guest links are paused, or new members wait too long here."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests, or too many links made this hour."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guest-links [post]
func (a *API) createLink(w http.ResponseWriter, r *http.Request) error {
	var req MakeRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	link, err := a.makeLink(r.Context(), auth.UserFrom(r.Context()).Subject(), req)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusCreated, link)
	return nil
}

// listLinks handles GET /api/me/guest-links.
//
// @Summary List my guest links
// @Description The guest links the signed-in member made that still let somebody in or have guests inside, newest first, with their codes, and what a new one is bound by. Needs a session only, so a member whose right was withdrawn still sees (and can close) what they made. 404 while guest links are not available.
// @ID listOwnGuestLinks
// @Tags Guests
// @Produce json
// @Security cookieAuth
// @Success 200 {object} LinkList "The member's links and the bounds."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: guest links are not available."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/me/guest-links [get]
func (a *API) listLinks(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	sub := auth.UserFrom(ctx).Subject()
	snap, err := a.Perms.Snapshot(ctx)
	if err != nil {
		return err
	}
	out := LinkList{MaxLive: liveLimit(snap, sub), SpeakWaitMinutes: minutes(snap.GuestWait(perm.GuestTalk)), WriteWaitMinutes: minutes(snap.GuestWait(perm.GuestChat))}
	if out.Settings, err = loadSettings(ctx, a.DB); err != nil {
		return err
	}
	if out.Links, err = openLinks(ctx, a.DB, snap, &sub.ID); err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func minutes(d time.Duration) int { return int(d / time.Minute) }

// deleteLink handles DELETE /api/guest-links/{id}.
//
// @Summary Close a guest link
// @Description Closes a guest link for good and ends the visits of everybody who came in through it. For the member who made it, also after they lost the right to share, and for holders of Manage invites who see the channel; for everybody else the link does not exist (404). Closing a closed link changes nothing. 404 while guest links are not available.
// @ID closeGuestLink
// @Tags Guests
// @Produce json
// @Security cookieAuth
// @Param id path string true "Resource ID." Format(uuid)
// @Success 204 "Success, no content."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, bad IDs or failed validation."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: the link does not exist or is not the member's to close."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guest-links/{id} [delete]
func (a *API) deleteLink(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.PathUUID(r, "id")
	if err != nil {
		return err
	}
	if err := a.closeLink(r.Context(), auth.UserFrom(r.Context()).Subject(), id); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// adminOverview handles GET /api/admin/guests.
//
// @Summary Read the guest settings and all guest links
// @Description Owner and Administrators only. The community's settings for guest links, whether they are paused, every link that still lets somebody in or has guests inside, and the visits that are not deleted, those in Talks too; the Owner also gets the address of each while it is kept. The codes are left out: an administrator closes links, and shares their own. 404 while guest links are not available.
// @ID getGuestsOverview
// @Tags Guests
// @Produce json
// @Security cookieAuth
// @Success 200 {object} AdminOverview "Settings and links."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: only the Owner and members with the Administrator permission may read it."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: guest links are not available."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/admin/guests [get]
func (a *API) adminOverview(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	snap, err := a.Perms.Snapshot(ctx)
	if err != nil {
		return err
	}
	var out AdminOverview
	if out.Settings, err = loadSettings(ctx, a.DB); err != nil {
		return err
	}
	if out.Pause, err = raid.GetGuestPause(ctx, a.DB); err != nil {
		return err
	}
	if out.Links, err = openLinks(ctx, a.DB, snap, nil); err != nil {
		return err
	}
	if out.Visits, err = a.listVisits(ctx, snap.IsOwner(auth.UserFrom(ctx).Subject())); err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

// putSettings handles PUT /api/admin/guests/settings.
//
// @Summary Set who may make guest links, or switch them off
// @Description Owner and Administrators only; audited. Both fields are required. Switched off, or limited to holders of Manage invites, the links of everybody who may not make them any more let nobody in, and their guests see nothing from that moment on. Broadcasts permissions_changed. 404 while guest links are not available.
// @ID setGuestSettings
// @Tags Guests
// @Accept json
// @Produce json
// @Security cookieAuth
// @Param request body Settings true "New settings."
// @Success 200 {object} Settings "The settings now in force."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields or failed validation."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: only the Owner and members with the Administrator permission may change it, or cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: guest links are not available."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/admin/guests/settings [put]
func (a *API) putSettings(w http.ResponseWriter, r *http.Request) error {
	var req struct {
		Enabled *bool  `json:"enabled"`
		Who     string `json:"who"`
	}
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	if req.Enabled == nil {
		return httpx.ErrInvalidInput("enabled is required")
	}
	s := Settings{Enabled: *req.Enabled, Who: req.Who}
	if err := saveSettings(r.Context(), a.DB, s); err != nil {
		return err
	}
	a.Perms.Changed(nil)
	httpx.WriteJSON(w, http.StatusOK, s)
	return nil
}
