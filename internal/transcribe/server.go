// Package transcribe is the program that turns voice messages into text
// (cmd/transcriber). It runs beside the server in a container without
// internet, rights or a writable disk, and does one job at a time: check that
// the file is one our own writer made, decode it, cut it into pieces of at
// most 30 seconds and hand them to the process that holds the model. No sound
// and no text ever reaches a log.
package transcribe

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/safego"
	"github.com/mnema-xyz/talk/v4/internal/voicefile"
)

// Reasons in the "error" field of an answer without text: stable strings.
const (
	ReasonToken    = "token"         // wrong or no token
	ReasonBusy     = "busy"          // another job is running, ask again
	ReasonUpload   = "upload"        // the file did not arrive, or too slowly
	ReasonTooLarge = "too_large"     // over 4 MB
	ReasonNotVoice = "not_voice"     // not a file that voicefile.Repack writes, or not decodable
	ReasonNoSpeech = "no_speech"     // nothing said in it
	ReasonTooSlow  = "too_slow"      // over the time limit
	ReasonMemory   = "out_of_memory" // the system ended the model
	ReasonEngine   = "model_failed"  // the model did not start, or broke
	ReasonStopping = "shutting_down" // the program is ending
)

const (
	uploadTimeout = 15 * time.Second
	replyTimeout  = 10 * time.Second
	// jobTimeout covers loading the model and five minutes of speech on a
	// processor several times slower than the ones it was measured on.
	jobTimeout  = 10 * time.Minute
	idleTimeout = 2 * time.Minute
)

// server is the HTTP side.
type server struct {
	token  string
	engine *engine
	log    *slog.Logger
	job    time.Duration
	upload time.Duration

	// place holds one entry while a job runs.
	place chan struct{}
}

func newServer(token string, command []string, log *slog.Logger) *server {
	return &server{
		token:  token,
		engine: &engine{command: command, idle: idleTimeout},
		log:    log,
		job:    jobTimeout,
		upload: uploadTimeout,
		place:  make(chan struct{}, 1),
	}
}

// ServeHTTP serves POST /v1/transcribe (Bearer token, the file as the body)
// and GET /healthz, which says that the program runs and leaves the model alone.
func (s *server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch {
	case r.URL.Path == "/healthz" && r.Method == http.MethodGet:
		w.WriteHeader(http.StatusNoContent)
	case r.URL.Path == "/v1/transcribe" && r.Method == http.MethodPost:
		s.transcribe(w, r)
	default:
		http.NotFound(w, r)
	}
}

func (s *server) authorized(r *http.Request) bool {
	got, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	return ok && subtle.ConstantTimeCompare([]byte(got), []byte(s.token)) == 1
}

// failure is an answer without text.
type failure struct {
	status int
	reason string
}

func (s *server) transcribe(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		s.reply(w, "", &failure{http.StatusUnauthorized, ReasonToken})
		return
	}
	// The place comes before the upload, so at most one file is in memory.
	select {
	case s.place <- struct{}{}:
		defer func() { <-s.place }()
	default:
		w.Header().Set("Retry-After", "5")
		s.reply(w, "", &failure{http.StatusServiceUnavailable, ReasonBusy})
		return
	}
	began := time.Now()
	ctx, cancel := context.WithTimeout(r.Context(), s.job)
	defer cancel()
	text, length, fail := s.run(ctx, w, r)
	outcome := "text"
	if fail != nil {
		outcome = fail.reason
	}
	s.log.Info("job done", "outcome", outcome, "sound_s", length.Seconds(), "took_ms", time.Since(began).Milliseconds())
	s.reply(w, text, fail)
}

// run does the job. length is how much sound the file holds.
func (s *server) run(ctx context.Context, w http.ResponseWriter, r *http.Request) (text string, length time.Duration, fail *failure) {
	file, fail := s.receive(w, r)
	if fail != nil {
		return "", 0, fail
	}
	track, err := voicefile.Read(file)
	if err != nil {
		return "", 0, &failure{http.StatusUnprocessableEntity, ReasonNotVoice}
	}
	length = time.Duration(track.Samples-track.PreSkip) * time.Second / 48000
	parts, err := prepare(ctx, track)
	if err != nil {
		return "", length, s.explain(ctx, err)
	}
	if len(parts) > 0 {
		text, err = s.engine.recognize(ctx, parts)
	}
	if err != nil {
		return "", length, s.explain(ctx, err)
	}
	if text == "" {
		return "", length, &failure{http.StatusUnprocessableEntity, ReasonNoSpeech}
	}
	return text, length, nil
}

func (s *server) receive(w http.ResponseWriter, r *http.Request) ([]byte, *failure) {
	conn := http.NewResponseController(w)
	// For the upload alone: net/http lifts it once the body is read.
	_ = conn.SetReadDeadline(time.Now().Add(s.upload))
	file, err := io.ReadAll(http.MaxBytesReader(w, r.Body, voicefile.MaxBytes))
	if tooLarge := (*http.MaxBytesError)(nil); errors.As(err, &tooLarge) {
		return nil, &failure{http.StatusRequestEntityTooLarge, ReasonTooLarge}
	}
	if err != nil {
		return nil, &failure{http.StatusBadRequest, ReasonUpload}
	}
	return file, nil
}

var errUndecodable = errors.New("the sound cannot be decoded")

// prepare returns the pieces for the model. A piece without any sound is left
// out, so a silent file never starts it.
func prepare(ctx context.Context, track *voicefile.Track) (parts [][]int16, err error) {
	safego.Run("transcribe.decode", func() { err = errUndecodable }, func() {
		var pcm []int16
		if pcm, err = decode(ctx, track); err != nil {
			err = errors.Join(errUndecodable, err)
			return
		}
		for _, piece := range pieces(pcm) {
			if piece = level(piece); piece != nil {
				parts = append(parts, piece)
			}
		}
	})
	return parts, err
}

// explain turns an error of a job into an answer. The time limit comes first:
// it ends the model, so the model's own error says nothing then.
func (s *server) explain(ctx context.Context, err error) *failure {
	switch {
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		return &failure{http.StatusGatewayTimeout, ReasonTooSlow}
	case ctx.Err() != nil:
		return &failure{http.StatusServiceUnavailable, ReasonStopping}
	case errors.Is(err, errUndecodable):
		return &failure{http.StatusUnprocessableEntity, ReasonNotVoice}
	case errors.Is(err, errMemory):
		return &failure{http.StatusInsufficientStorage, ReasonMemory}
	default:
		s.log.Error("the model failed", "err", err)
		return &failure{http.StatusBadGateway, ReasonEngine}
	}
}

func (s *server) reply(w http.ResponseWriter, text string, fail *failure) {
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(replyTimeout))
	w.Header().Set("Content-Type", "application/json")
	body := map[string]string{"text": text}
	if fail != nil {
		w.WriteHeader(fail.status)
		body = map[string]string{"error": fail.reason}
	}
	_ = json.NewEncoder(w).Encode(body)
}
