package round

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
)

const (
	// createsPerMinute bounds the attempts to ask; how many a member may ask
	// is counted in the table (checkLimits).
	createsPerMinute = 10
	// answersPerMinute bounds a member's answers, and what they do to rounds
	// of their own: each one is broadcast to the channel.
	answersPerMinute = 30
	// updateLimit is how long loading and sending one round_update may take,
	// waiting for its turn included.
	updateLimit = 5 * time.Second
)

// Mount registers the member routes (RequireUser applies).
func (s *Service) Mount(r chi.Router) {
	r.With(s.creates.By(auth.UserKey)).Post("/channels/{channelID}/rounds", httpx.Handle(s.create))
	r.Group(func(r chi.Router) {
		r.Use(s.answers.By(auth.UserKey))
		r.Put("/channels/{channelID}/messages/{messageID}/round/answer", httpx.Handle(s.answer))
		r.Post("/channels/{channelID}/messages/{messageID}/round/go", httpx.Handle(s.goAhead))
		r.Post("/channels/{channelID}/messages/{messageID}/round/cancel", httpx.Handle(s.callOff))
	})
}

// CreateRequest is the body of POST /api/channels/{channelID}/rounds.
type CreateRequest struct {
	Text string `json:"text" minLength:"1" maxLength:"300"`
	// StartTime is between now and 7 days ahead, by the server's clock.
	StartTime time.Time `json:"start_time" format:"date-time"`
	// Needed is how many besides the caller make it enough.
	Needed int `json:"needed" minimum:"1" maximum:"50"`
	// TalkID is where it happens: a Talk the caller may join.
	TalkID *uuid.UUID `json:"talk_id" binding:"optional" format:"uuid"`
}

// AnswerRequest is the body of PUT .../round/answer.
type AnswerRequest struct {
	// In says yes; false takes the yes back.
	In bool `json:"in"`
}

// create handles POST /api/channels/{channelID}/rounds.
//
// @Summary Ask "Who's in?"
// @Description Posts the question as a message with a round and broadcasts message_create. In a text channel or the chat of a Talk, not in a conversation. Needs Send messages; slow mode, waiting times and automod apply. A member asks at most 3 rounds in 10 minutes and has at most 3 open, a channel at most 10. Feature messages.rounds.
// @ID createRound
// @Tags Rounds
// @Accept json
// @Produce json
// @Security cookieAuth
// @Param channelID path string true "Channel ID." Format(uuid)
// @Param body body CreateRequest true "The question."
// @Success 201 {object} core.Message "Created message with its round."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, bad IDs or failed validation."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: missing the Send messages permission in the channel, not a member, or cross-origin request rejected. RULES_NOT_ACCEPTED: the member has not accepted the community rules yet."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: no such channel or Talk, or it is hidden from the caller."
// @Failure 409 {object} httpx.ErrorResponse "CONFLICT: the limit of open rounds is reached, or the channel deletes its messages before the round would start."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry. Not sent for the limit of 3 rounds in 10 minutes."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/channels/{channelID}/rounds [post]
func (s *Service) create(w http.ResponseWriter, r *http.Request) error {
	channel, err := httpx.PathUUID(r, "channelID")
	if err != nil {
		return err
	}
	var in CreateRequest
	if err := httpx.DecodeJSON(r, &in); err != nil {
		return err
	}
	msg, err := s.Create(r.Context(), auth.UserFrom(r.Context()), channel, Input{Text: in.Text, Start: in.StartTime, Needed: in.Needed, TalkID: in.TalkID})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusCreated, msg)
	return nil
}

// answer handles PUT /api/channels/{channelID}/messages/{messageID}/round/answer.
//
// @Summary Say yes to a round, or take it back
// @Description Sets whether the caller is in. Broadcasts round_update. Feature messages.rounds.
// @ID answerRound
// @Tags Rounds
// @Accept json
// @Produce json
// @Security cookieAuth
// @Param channelID path string true "Channel ID." Format(uuid)
// @Param messageID path string true "ID of the message with the round." Format(uuid)
// @Param body body AnswerRequest true "The answer."
// @Success 200 {object} core.Round "The round as it is then."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, bad IDs or failed validation."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: the caller may not do that here, or is not a member; or cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: no such round, channel or Talk, or it is hidden from the caller."
// @Failure 409 {object} httpx.ErrorResponse "CONFLICT: the round is over, is the caller's own, or is full."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/channels/{channelID}/messages/{messageID}/round/answer [put]
func (s *Service) answer(w http.ResponseWriter, r *http.Request) error {
	var in AnswerRequest
	if err := httpx.DecodeJSON(r, &in); err != nil {
		return err
	}
	return s.change(w, r, func(ctx context.Context, user *auth.User, channel, message uuid.UUID) error {
		_, err := s.Answer(ctx, user, channel, message, in.In)
		return err
	})
}

// changing is something a member does to the round of a message.
type changing func(ctx context.Context, user *auth.User, channel, message uuid.UUID) error

// goAhead handles POST /api/channels/{channelID}/messages/{messageID}/round/go.
//
// @Summary Go ahead with who is in
// @Description Only the member who asked, while the round is open and somebody is in: those are enough from now on. Broadcasts round_update. Feature messages.rounds.
// @ID goAheadWithRound
// @Tags Rounds
// @Produce json
// @Security cookieAuth
// @Param channelID path string true "Channel ID." Format(uuid)
// @Param messageID path string true "ID of the message with the round." Format(uuid)
// @Success 200 {object} core.Round "The round as it is then."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): bad IDs."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: only the member who asked can do that; or cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: no such round, or it is hidden from the caller."
// @Failure 409 {object} httpx.ErrorResponse "CONFLICT: the round is over, or nobody has said yes yet."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/channels/{channelID}/messages/{messageID}/round/go [post]
func (s *Service) goAhead(w http.ResponseWriter, r *http.Request) error {
	return s.change(w, r, s.GoAhead)
}

// callOff handles POST /api/channels/{channelID}/messages/{messageID}/round/cancel.
//
// @Summary Call a round off
// @Description Only the member who asked. It takes no more answers and those who said yes are told. Broadcasts round_update. Feature messages.rounds.
// @ID callOffRound
// @Tags Rounds
// @Produce json
// @Security cookieAuth
// @Param channelID path string true "Channel ID." Format(uuid)
// @Param messageID path string true "ID of the message with the round." Format(uuid)
// @Success 200 {object} core.Round "The round as it is then."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): bad IDs."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: only the member who asked can do that; or cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: no such round, or it is hidden from the caller."
// @Failure 409 {object} httpx.ErrorResponse "CONFLICT: the round is over."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/channels/{channelID}/messages/{messageID}/round/cancel [post]
func (s *Service) callOff(w http.ResponseWriter, r *http.Request) error {
	return s.change(w, r, s.CallOff)
}

// change runs do, tells the channel and answers with the round as it is then.
func (s *Service) change(w http.ResponseWriter, r *http.Request, do changing) error {
	channel, err := httpx.PathUUID(r, "channelID")
	if err != nil {
		return err
	}
	message, err := httpx.PathUUID(r, "messageID")
	if err != nil {
		return err
	}
	if err := do(r.Context(), auth.UserFrom(r.Context()), channel, message); err != nil {
		return err
	}
	round, err := s.publish(r.Context(), channel, message)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, round)
	return nil
}

// Update is the payload of round_update: the round after an answer, a word of
// the asker or its end, for everyone who can view the channel.
type Update struct {
	MessageID uuid.UUID  `json:"message_id" format:"uuid"`
	ChannelID uuid.UUID  `json:"channel_id" format:"uuid"`
	Round     core.Round `json:"round"`
}

func (Update) EventName() string { return events.RoundUpdate }

// publish sends the round of a message to its channel and returns it. The
// change is stored already, so a client that went away does not stop it.
func (s *Service) publish(ctx context.Context, channel, message uuid.UUID) (*core.Round, error) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), updateLimit)
	defer cancel()
	select {
	case s.turn <- struct{}{}:
		defer func() { <-s.turn }()
	case <-ctx.Done():
		slog.Error("round update not sent", "message_id", message, "err", ctx.Err())
		return nil, ctx.Err()
	}
	r, err := core.LoadRound(ctx, s.DB, message)
	if err != nil {
		slog.Error("round update not sent", "message_id", message, "err", err)
		return nil, err
	}
	if r == nil {
		return nil, errNotFound // the message was deleted meanwhile
	}
	s.Events.BroadcastChannel(channel, Update{MessageID: message, ChannelID: channel, Round: *r})
	return r, nil
}
