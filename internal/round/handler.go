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

// Mount registers the member routes (RequireUser applies). The caller mounts
// them only while messages.rounds is on. The API reference gets them with
// that flag: it describes exactly the routes that exist.
func (s *Service) Mount(r chi.Router) {
	r.With(s.creates.By(auth.UserKey)).Post("/channels/{channelID}/rounds", httpx.Handle(s.create))
	r.Group(func(r chi.Router) {
		r.Use(s.answers.By(auth.UserKey))
		r.Put("/channels/{channelID}/messages/{messageID}/round/answer", httpx.Handle(s.answer))
		r.Post("/channels/{channelID}/messages/{messageID}/round/go", s.asked(s.GoAhead))
		r.Post("/channels/{channelID}/messages/{messageID}/round/cancel", s.asked(s.CallOff))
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

func (s *Service) asked(do changing) http.HandlerFunc {
	return httpx.Handle(func(w http.ResponseWriter, r *http.Request) error { return s.change(w, r, do) })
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
