package guest

import (
	"context"
	"errors"
	"net/http"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// membership says how far a guest is on the way to an account (Me.Membership).
func (v *Visitor) membership() string {
	switch {
	case v.Allowed:
		return "allowed"
	case v.Asked:
		return "asked"
	}
	return "none"
}

// postMembership handles POST /api/guest/membership.
//
// @Summary Ask to become a member
// @Description For guests only, once per visit. It gives nothing: members who may invite see it and can allow it. Whether they did stands in GET /api/guest/me (`membership`).
// @ID askGuestMembership
// @Tags Guests
// @Produce json
// @Success 204 "Success, no content."
// @Failure 401 {object} httpx.ErrorResponse "UNAUTHORIZED: no visit is running."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: guest links are not available."
// @Failure 409 {object} httpx.ErrorResponse "CONFLICT: asked already in this visit."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guest/membership [post]
func (a *API) postMembership(w http.ResponseWriter, r *http.Request) error {
	if err := a.askMembership(r.Context(), From(r.Context()).ID); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// becomeMember handles POST /api/guest/signup.
//
// @Summary Become a member
// @Description For guests whom a member allows it. Everything is asked again: the visit, the permission, whether the member who gave it still may, a pause, a lockdown and the limit of new members. The name stays the one the others saw. Ends the visit: its connections close, the guest cookie is cleared and a member's session cookie is set. 10 attempts an hour per address.
// @ID signUpAsGuest
// @Tags Guests
// @Accept json
// @Produce json
// @Param request body SignupRequest true "Request body."
// @Success 201 {object} auth.UserEnvelope "The new member."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, or a username or password that breaks the rules."
// @Failure 401 {object} httpx.ErrorResponse "UNAUTHORIZED: no visit is running."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: nobody allows it, it was taken back, or cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: guest links are not available."
// @Failure 409 {object} httpx.ErrorResponse "CONFLICT: the username is taken, or guests are paused."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 503 {object} httpx.ErrorResponse "UNAVAILABLE: sign-ups are paused, or the server is busy."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guest/signup [post]
func (a *API) becomeMember(w http.ResponseWriter, r *http.Request) error {
	var req SignupRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	u, version, err := a.signUp(r.Context(), From(r.Context()), req)
	if err != nil {
		if errors.Is(err, auth.ErrServerBusy) {
			w.Header().Set("Retry-After", "2")
		}
		return err
	}
	if err := a.Sessions.Start(w, u, version); err != nil {
		return err
	}
	a.Sessions.EndGuest(w)
	out := *u
	// As at the other sign-up: an unreadable permission state changes nothing here.
	if snap, err := a.Perms.Snapshot(r.Context()); err == nil {
		out.RulesPending = snap.RulesPending(u.ID)
	}
	httpx.WriteJSON(w, http.StatusCreated, auth.UserEnvelope{User: out})
	return nil
}

// getMembership handles GET /api/guests/{userID}/membership.
//
// @Summary Read what taking a guest in means
// @Description Everything the window needs in which a member decides: which guest it is, whether a member has the same name, what a new member sees and may do, and who allows it already. For members who view the place and may invite to the whole server. 404 while guest links are not available.
// @ID getGuestMembership
// @Tags Guests
// @Produce json
// @Security cookieAuth
// @Param userID path string true "The guest." Format(uuid)
// @Success 200 {object} Membership "The guest and what the membership gives."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): bad IDs."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: the member may not invite."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: no such guest is here, or the member does not see the place."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guests/{userID}/membership [get]
func (a *API) getMembership(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.PathUUID(r, "userID")
	if err != nil {
		return err
	}
	m, err := a.membership(r.Context(), auth.UserFrom(r.Context()).Subject(), id)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, m)
	return nil
}

// putMembership handles PUT /api/guests/{userID}/membership.
//
// @Summary Allow a guest to become a member
// @Description Only after the guest asked, for members who view the place and may invite to the whole server. It counts like one of the member's invites, for their limits too. Recorded in the audit log as guest.take_in with the member's name. It lasts until the guest signs up, the visit ends or it is taken back. Allowing it again changes nothing.
// @ID allowGuestMembership
// @Tags Guests
// @Produce json
// @Security cookieAuth
// @Param userID path string true "The guest." Format(uuid)
// @Success 204 "Success, no content."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): bad IDs."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: the member may not invite, or cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: no such guest is here, or the member does not see the place."
// @Failure 409 {object} httpx.ErrorResponse "CONFLICT: the guest has not asked, somebody else allows it already, the member has too many active invites, or guests are paused."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests, or too many invites this hour."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guests/{userID}/membership [put]
func (a *API) putMembership(w http.ResponseWriter, r *http.Request) error {
	return a.changeMembership(w, r, a.allow)
}

// deleteMembership handles DELETE /api/guests/{userID}/membership.
//
// @Summary Take the permission to become a member back
// @Description For the member who gave it and for holders of Manage invites who see the place, until the guest has signed up. Recorded in the audit log as guest.take_back.
// @ID takeBackGuestMembership
// @Tags Guests
// @Produce json
// @Security cookieAuth
// @Param userID path string true "The guest." Format(uuid)
// @Success 204 "Success, no content."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): bad IDs."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: no such guest is here any more, or it is not the member's to take back."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guests/{userID}/membership [delete]
func (a *API) deleteMembership(w http.ResponseWriter, r *http.Request) error {
	return a.changeMembership(w, r, a.takeBack)
}

func (a *API) changeMembership(w http.ResponseWriter, r *http.Request, change func(ctx context.Context, sub perm.Subject, guest uuid.UUID) error) error {
	id, err := httpx.PathUUID(r, "userID")
	if err != nil {
		return err
	}
	if err := change(r.Context(), auth.UserFrom(r.Context()).Subject(), id); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}
