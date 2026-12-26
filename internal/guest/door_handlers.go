package guest

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/metrics"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// MountGuests registers everything for people without an account: the door,
// and behind it what a guest may do. inside adds the routes of other packages
// behind the door; From tells them the guest.
func (a *API) MountGuests(r chi.Router, inside func(chi.Router)) {
	r.Route("/guest", func(g chi.Router) {
		g.Use(whileOpen, httpx.MaxBody(httpx.DefaultMaxBody))
		g.With(a.doors.challenges.PerIP).Post("/challenge", httpx.Handle(a.newChallenge))
		g.With(a.doors.checks.PerIP, a.doors.checksSite.By(httpx.ClientAggregateKey)).Post("/check", httpx.Handle(a.checkCode))
		g.With(a.doors.entries.PerIP).Post("/enter", httpx.Handle(a.comeIn))
		g.With(a.doors.waits.PerIP).Post("/wait", httpx.Handle(a.askAgain))
		g.Group(func(in chi.Router) {
			in.Use(a.requireGuest, httpx.BySafeMethod(a.visits.reads.By(visitorID), a.visits.writes.By(visitorID)))
			in.Get("/me", httpx.Handle(a.getMe))
			in.Post("/leave", httpx.Handle(a.leave))
			in.Post("/membership", httpx.Handle(a.postMembership))
			in.With(a.doors.signupsSite.By(httpx.ClientAggregateKey), a.doors.signups.PerIP).Post("/signup", httpx.Handle(a.becomeMember))
			inside(in)
		})
	})
}

// Challenge is the answer of POST /api/guest/challenge.
type Challenge struct {
	Challenge string `json:"challenge"`
	// Tasks is how many numbers the solution has, Bits how many leading zero
	// bits each has to reach.
	Tasks int `json:"tasks" minimum:"1"`
	Bits  int `json:"bits" minimum:"1"`
}

// newChallenge handles POST /api/guest/challenge.
//
// @Summary Get a proof of work for the door
// @Description No session needed. The solution is one number (0 to 4294967295) per task: the SHA-256 of the challenge as text, the number of the task as one byte (0 first) and the number as four bytes, big endian, begins with at least `bits` zero bits. A challenge is good for five minutes and once. It slows scripts down and proves nothing about a person. 404 while guest links are not available.
// @ID newGuestChallenge
// @Tags Guests
// @Produce json
// @Success 200 {object} Challenge "The challenge."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: guest links are not available."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guest/challenge [post]
func (a *API) newChallenge(w http.ResponseWriter, _ *http.Request) error {
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, Challenge{Challenge: a.proofs.challenge(), Tasks: proofTasks, Bits: proofBits})
	return nil
}

// CheckRequest is the body of POST /api/guest/check.
type CheckRequest struct {
	// Code is the end of the link.
	Code      string `json:"code" maxLength:"64"`
	Challenge string `json:"challenge" maxLength:"128"`
	// Solution is one number per task of the challenge.
	Solution []uint32 `json:"solution" minItems:"16" maxItems:"16"`
}

// checkCode handles POST /api/guest/check.
//
// @Summary Ask what a guest link opens
// @Description No session needed, but a solved challenge. A code that lets nobody in answers `{"valid": false}` and nothing else, whatever the reason: unknown, closed, run out, paused, or its maker may not share the place any more. A link that asks says only that, with the community's rules and a ticket. Otherwise the answer also names the place, how many people are in the Talk (never who), and whether there is room. The ticket opens the door once within five minutes. 10 wrong codes an hour per address, 20 questions in 10 minutes. The code travels only in this body, never in an address.
// @ID checkGuestLink
// @Tags Guests
// @Accept json
// @Produce json
// @Param request body CheckRequest true "Request body."
// @Success 200 {object} CheckAnswer "What the code opens."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, or a challenge that is not solved, used or too old."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: guest links are not available."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many questions or wrong codes."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guest/check [post]
func (a *API) checkCode(w http.ResponseWriter, r *http.Request) error {
	var req CheckRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	if ok, by, retry := a.doors.chargeWrong(r); !ok {
		metrics.GuestCodes.With("limited").Inc()
		by.WriteRefused(w, retry)
		return nil
	}
	if !a.proofs.accept(req.Challenge, req.Solution) {
		a.doors.forgiveWrong(r)
		return httpx.ErrInvalidInput("the challenge is not solved: get a new one")
	}
	out, err := a.check(r.Context(), req.Code)
	if err != nil {
		return err
	}
	if out.Valid {
		a.doors.forgiveWrong(r)
		metrics.GuestCodes.With("right").Inc()
	} else {
		metrics.GuestCodes.With("wrong").Inc()
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

// Me is a guest as they see themselves.
type Me struct {
	ID uuid.UUID `json:"id" format:"uuid"`
	// Name is the one the others see: with a number behind it when the chosen
	// one was taken.
	Name      string    `json:"name"`
	Place     Place     `json:"place"`
	ChannelID uuid.UUID `json:"channel_id" format:"uuid"`
	// PostID is the forum post; only with the scope "post".
	PostID    *uuid.UUID `json:"post_id,omitempty" binding:"optional" format:"uuid"`
	CanWrite  bool       `json:"can_write"`
	CanReact  bool       `json:"can_react"`
	CanSpeak  bool       `json:"can_speak"`
	EnteredAt time.Time  `json:"entered_at" format:"date-time"`
	// EndsAt is when the visit is over at the latest.
	EndsAt time.Time `json:"ends_at" format:"date-time"`
	// Membership: none; asked, for this visit it can be asked once; allowed,
	// they may sign up (POST /api/guest/signup) until it is taken back.
	Membership string `json:"membership" enums:"none,asked,allowed"`
}

// comeIn handles POST /api/guest/enter.
//
// @Summary Come in as a guest
// @Description No session needed, but the ticket of a check, good once. Everything is asked again: the link, the rights of its maker, the rules, the limits (20 new guests in 10 minutes per link, 30 per place, 10 an hour and 3 at once per address and link) and whether there is room. When it is full, the guest longest without a sign, at least two minutes, gives up their place. A name somebody at the place has gets a number behind it, and it cannot be changed later. Sets the guest cookie, which no route for members takes. A visit this browser still had ends. A link that asks answers 202 after the same checks, but does not say that a Talk is empty: the question goes to the members, and the page asks POST /api/guest/wait for the answer. The name and the link are fixed with that. Such links take 5 questions in 10 minutes per address and two at a time, 20 in 10 minutes per link and 3 at a time; beyond the last it is full. After a no nobody is asked again for this address at this link for 10 minutes; the page is told the same as without an answer.
// @ID enterAsGuest
// @Tags Guests
// @Accept json
// @Produce json
// @Param request body EnterRequest true "Request body."
// @Success 201 {object} Me "The visit."
// @Success 202 {object} WaitAnswer "The link asks: wait for the answer."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, a bad or reserved name, or a ticket that is used or too old."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: the link does not work any more, or guest links are not available."
// @Failure 409 {object} httpx.ErrorResponse "CONFLICT: it is full, nobody is in the Talk yet, the rules have changed, guests are paused, or the request comes from a member."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests, or too many guests came in lately."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guest/enter [post]
func (a *API) comeIn(w http.ResponseWriter, r *http.Request) error {
	var req EnterRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	if _, err := a.Sessions.Authenticate(r); err == nil {
		return httpx.ErrConflict("you are a member here")
	}
	name, err := guestName(req.Name)
	if err != nil {
		return err
	}
	e := entry{name: name, rules: req.RulesVersion, address: httpx.ClientIPKey(r), ip: a.keptAddress(r)}
	var ok bool
	if e.ticket, ok = a.tickets.take(req.Ticket); !ok {
		return httpx.ErrInvalidInput("the ticket is used or too old: check the link again")
	}
	if v, err := a.visitor(r); err == nil {
		e.before = v.ID
	}
	id, asks, err := a.enter(r.Context(), e)
	if errors.Is(err, errAsk) {
		handle, err := a.ask(r.Context(), e, *asks)
		if err != nil {
			return err
		}
		writeWait(w, http.StatusAccepted, WaitAnswer{Wait: handle, State: waitOpen})
		return nil
	}
	if err != nil {
		return err
	}
	v, err := a.visit(r.Context(), id, 0)
	if err != nil {
		return err
	}
	return a.welcome(w, r, v)
}

// welcome starts the session of a guest.
func (a *API) welcome(w http.ResponseWriter, r *http.Request, v *Visitor) error {
	me, err := a.me(r.Context(), v)
	if err != nil {
		return err
	}
	if err := a.Sessions.StartGuest(w, v.ID, maxVisit); err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusCreated, me)
	return nil
}

func (a *API) me(ctx context.Context, v *Visitor) (*Me, error) {
	l := v.Visit.Link
	me := &Me{ID: v.ID, Name: v.Name, Place: Place{Scope: l.Kind}, ChannelID: l.Channel, EnteredAt: v.Visit.Since, EndsAt: v.Ends,
		CanWrite: v.Rights.Has(perm.SendMessages), CanReact: v.Rights.Has(perm.AddReactions), CanSpeak: v.Rights.Has(perm.Connect | perm.Speak)}
	me.Membership = v.membership()
	if l.Post != uuid.Nil {
		me.PostID = &l.Post
	}
	err := a.DB.QueryRow(ctx, `SELECT name, COALESCE((SELECT title FROM messages WHERE id = $2), '') FROM channels WHERE id = $1`, l.Channel, me.PostID).
		Scan(&me.Place.Name, &me.Place.Title)
	if err != nil {
		return nil, fmt.Errorf("read the place of a visit: %w", err)
	}
	return me, nil
}

// getMe handles GET /api/guest/me.
//
// @Summary Read my visit
// @Description For guests only, with the guest cookie. 401 once the visit is over: left, removed, the link closed, 12 hours passed, or its maker may not share the place any more.
// @ID getGuestVisit
// @Tags Guests
// @Produce json
// @Success 200 {object} Me "The visit."
// @Failure 401 {object} httpx.ErrorResponse "UNAUTHORIZED: no visit is running."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: guest links are not available."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guest/me [get]
func (a *API) getMe(w http.ResponseWriter, r *http.Request) error {
	me, err := a.me(r.Context(), From(r.Context()))
	if err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, me)
	return nil
}

// leave handles POST /api/guest/leave.
//
// @Summary End my visit
// @Description For guests only. The visit cannot be taken up again; the link may let the same person in as a new guest.
// @ID leaveAsGuest
// @Tags Guests
// @Produce json
// @Success 204 "Success, no content."
// @Failure 401 {object} httpx.ErrorResponse "UNAUTHORIZED: no visit is running."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: guest links are not available."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guest/leave [post]
func (a *API) leave(w http.ResponseWriter, r *http.Request) error {
	if err := a.endVisit(r.Context(), From(r.Context()).ID); err != nil {
		return err
	}
	a.Sessions.EndGuest(w)
	w.WriteHeader(http.StatusNoContent)
	return nil
}
