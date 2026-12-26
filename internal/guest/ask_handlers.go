package guest

import (
	"crypto/sha256"
	"errors"
	"net/http"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
)

// WaitRequest is the body of POST /api/guest/wait.
type WaitRequest struct {
	// Wait is the one from the door.
	Wait string `json:"wait" maxLength:"64"`
}

// WaitAnswer says how it stands with somebody who waits.
type WaitAnswer struct {
	// Wait is what the page asks with; only in the answer of the door.
	Wait string `json:"wait,omitempty" binding:"optional"`
	// State is waiting, or why it is over: no_answer (nobody said yes),
	// closed (the link does not let anybody in any more) or full.
	State string `json:"state" enums:"waiting,no_answer,closed,full"`
}

func writeWait(w http.ResponseWriter, status int, out WaitAnswer) {
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, status, out)
}

// askAgain handles POST /api/guest/wait.
//
// @Summary Ask whether somebody lets me in
// @Description No session needed, but what POST /api/guest/enter answered for a link that asks. Ask every 3 seconds. 202 while the question is open, at most two minutes. After a yes 201, the guest cookie and the visit, as from the door; the place is kept for 30 seconds. 409 with one state when it is over: `no_answer` for a no as well as for no answer at all, `closed` for a closed link, a pause or a lost right, `full`. A page that does not ask for 30 seconds loses its question.
// @ID waitAsGuest
// @Tags Guests
// @Accept json
// @Produce json
// @Param request body WaitRequest true "Request body."
// @Success 201 {object} Me "The visit."
// @Success 202 {object} WaitAnswer "Nobody has answered yet."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON or unknown JSON fields."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: guest links are not available."
// @Failure 409 {object} WaitAnswer "It is over; `state` says why."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guest/wait [post]
func (a *API) askAgain(w http.ResponseWriter, r *http.Request) error {
	var req WaitRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	key := waitKey(sha256.Sum256([]byte(req.Wait)))
	if ok, retry := a.doors.waitsEach.Allow(string(key[:])); !ok {
		a.doors.waitsEach.WriteRefused(w, retry)
		return nil
	}
	guest, first, state, err := a.look(r.Context(), key)
	if err != nil {
		return err
	}
	if guest != uuid.Nil {
		v, err := a.begin(r.Context(), guest, first)
		if err == nil {
			return a.welcome(w, r, v)
		}
		if !errors.Is(err, errNoVisit) {
			return err
		}
		state = waitClosed // let in, and over before their page came
	}
	status := http.StatusConflict
	if state == waitOpen {
		status = http.StatusAccepted
	}
	writeWait(w, status, WaitAnswer{State: state})
	return nil
}

// answerQuestion handles POST /api/guest-requests/{id}.
//
// @Summary Let somebody in, or not
// @Description Answers a `guest_request`. For members who could make the link themselves right now and, for a Talk, are in it; for everybody else, and once the question is over, it does not exist (404). The first answer counts. A yes asks everything again (the link, the rights of its maker and of the member, the limits, whether there is room) and takes the place at once. A no is told to the one who waits like no answer at all. 404 while guest links are not available.
// @ID answerGuestRequest
// @Tags Guests
// @Accept json
// @Produce json
// @Security cookieAuth
// @Param id path string true "The question." Format(uuid)
// @Param request body object{allow=bool} true "Request body."
// @Success 204 "Success, no content."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, bad IDs or failed validation."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: nobody waits for this answer any more, it is not the member's to give, or the link does not work any more."
// @Failure 409 {object} httpx.ErrorResponse "CONFLICT: it is full, guests are paused, or the rules have changed meanwhile."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests, or too many guests came in lately."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guest-requests/{id} [post]
func (a *API) answerQuestion(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.PathUUID(r, "id")
	if err != nil {
		return err
	}
	var req struct {
		Allow *bool `json:"allow"`
	}
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	if req.Allow == nil {
		return httpx.ErrInvalidInput("allow is required")
	}
	if err := a.answer(r.Context(), auth.UserFrom(r.Context()).Subject(), id, *req.Allow); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}
