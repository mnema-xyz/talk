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
		s.announce(r.Context(), id, StateNone, "")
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
