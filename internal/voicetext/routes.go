package voicetext

import (
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/media"
)

// Mount registers POST and DELETE /media/{id}/voice-text. The caller mounts
// them only while the feature is on, behind the member session: guests and
// bots have no way here.
func (s *Service) Mount(r chi.Router) {
	r.Post("/media/{id}/voice-text", httpx.Handle(s.postText))
	r.Delete("/media/{id}/voice-text", httpx.Handle(s.deleteText))
}

func (s *Service) seen(r *http.Request) (uuid.UUID, media.SeenFile, error) {
	id, err := httpx.PathUUID(r, "id")
	if err != nil {
		return uuid.Nil, media.SeenFile{}, err
	}
	file, err := s.Files.SeenVoice(r, id)
	return id, file, err
}

// postText handles POST /api/media/{id}/voice-text.
//
// @Summary Ask for the text of a voice message
// @Description Feature messages.voice_text: the route exists only on a server with the transcriber program. Answers with the text if there is one, otherwise queues the job; the result arrives as the voice_text event. Asking again changes nothing. There is one text per file, made by the transcriber the operator set up, seen by everyone who can see the message. State none means there is no text for this message, for good: nothing was recognised, it could not be made, a rule of automod refused it or its author removed it.
// @ID askVoiceText
// @Tags Media
// @Produce json
// @Security cookieAuth
// @Param id path string true "ID of the voice message's file." Format(uuid)
// @Success 200 {object} Answer "done with the text, or none."
// @Success 202 {object} Answer "waiting: queued."
// @Failure 400 {object} httpx.ErrorResponse "INVALID_INPUT: the ID is not a UUID."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: no such voice message, or it is hidden from the caller."
// @Failure 410 {object} httpx.ErrorResponse "The file was removed."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests, two texts already waited for by the caller, or 20 in the whole community."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Failure 503 {object} httpx.ErrorResponse "UNAVAILABLE: the server is busy."
// @Router /api/media/{id}/voice-text [post]
//
// postText answers with the text, or queues it. Asking again changes nothing.
func (s *Service) postText(w http.ResponseWriter, r *http.Request) error {
	id, _, err := s.seen(r)
	if err != nil {
		return err
	}
	answer, err := s.ask(r.Context(), id, auth.UserFrom(r.Context()).ID)
	if err != nil {
		return err
	}
	status := http.StatusOK
	if answer.State == StateWaiting {
		status = http.StatusAccepted
		s.poke()
	}
	httpx.WriteJSON(w, status, answer)
	return nil
}

// deleteText handles DELETE /api/media/{id}/voice-text.
//
// @Summary Remove the text of my voice message
// @Description Feature messages.voice_text: the route exists only on a server with the transcriber program. Only the author of the voice message, not even the Owner. Removes the text for everyone and for good, also before anybody asked for it, and broadcasts voice_text.
// @ID deleteVoiceText
// @Tags Media
// @Produce json
// @Security cookieAuth
// @Param id path string true "ID of the voice message's file." Format(uuid)
// @Success 204 "Removed."
// @Failure 400 {object} httpx.ErrorResponse "INVALID_INPUT: the ID is not a UUID."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: not the author, or cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: no such voice message, or it is hidden from the caller."
// @Failure 410 {object} httpx.ErrorResponse "The file was removed."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Failure 503 {object} httpx.ErrorResponse "UNAVAILABLE: the server is busy."
// @Router /api/media/{id}/voice-text [delete]
//
// deleteText takes the text of the caller's own voice message away for ever,
// whether there is one yet or not.
func (s *Service) deleteText(w http.ResponseWriter, r *http.Request) error {
	id, file, err := s.seen(r)
	if err != nil {
		return err
	}
	if file.UploaderID != auth.UserFrom(r.Context()).ID {
		return httpx.ErrForbidden("only the author may remove the text of a voice message")
	}
	changed, err := s.remove(r.Context(), id)
	if err != nil {
		return err
	}
	if changed {
		s.announce(r.Context(), id, StateNone)
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func (s *Service) poke() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}
