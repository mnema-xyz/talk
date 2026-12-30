// Package voicetext is the text under a voice message: a member asks for it,
// the queue in voice_texts holds the job, one worker hands the file to the
// optional program (cmd/transcriber) and stores what comes back. There is one
// text per file, made once. Two runs that worked on a file and failed leave it
// without one for ever. A run that could not work (program missing, busy, out
// of memory, badly set up) is not counted, so the program may get a file more
// often than twice, also after "later" and after a stop of the server. No
// sound and no text ever reaches a log.
package voicetext

import (
	"context"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/automod"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/media"
)

// Feature is the name of this feature in GET /api/health, listed only while
// the program is set up and messages.voice is on.
const Feature = "messages.voice_text"

const (
	// How many texts may be waiting or in work, for one member and in all.
	waitingPerMember = 2
	waitingInAll     = 20
	// maxTries is how many counted runs one file gets.
	maxTries = 2
)

// Files says whether the caller of a request sees a voice message
// (*media.Handler).
type Files interface {
	SeenVoice(r *http.Request, id uuid.UUID) (media.SeenFile, error)
}

// Timing is how long the worker waits. A zero field takes its default.
type Timing struct {
	// Job is how long one answer of the program may take.
	Job time.Duration
	// Pause is the wait after a job that did not work, doubled up to MaxPause
	// while it goes on.
	Pause, MaxPause time.Duration
	// GiveUp is how long the program may be out of reach before the waiting
	// jobs are dropped, so members can ask again later. One job that cannot
	// run for this long is dropped too.
	GiveUp time.Duration
	// Read is how long storage may take to give a file.
	Read time.Duration
	// Retry is the least time between the two counted runs of a file.
	Retry time.Duration
	// Idle is how often an empty queue is read again without being asked.
	Idle time.Duration
}

func (t Timing) withDefaults() Timing {
	or := func(v *time.Duration, def time.Duration) {
		if *v <= 0 {
			*v = def
		}
	}
	or(&t.Job, 11*time.Minute) // the program gives up after 10
	or(&t.Pause, 5*time.Second)
	or(&t.MaxPause, time.Minute)
	or(&t.GiveUp, time.Hour)
	or(&t.Read, time.Minute)
	or(&t.Retry, 10*time.Minute)
	or(&t.Idle, time.Minute)
	return t
}

// Config is what New needs.
type Config struct {
	DB      *db.Pool
	Store   media.Store
	Files   Files
	Events  events.Publisher
	Automod *automod.Engine
	// URL and Token reach the program.
	URL, Token string
	Timing     Timing
}

// Service serves the two routes and runs the queue.
type Service struct {
	Config
	program *program
	wake    chan struct{}
	stopped chan struct{}
	// downSince is when the program was first out of reach; the worker's own.
	downSince time.Time
	// failing is since when a job could not run; the worker's own.
	failing map[uuid.UUID]time.Time
}

// New builds the service; Run works the queue.
func New(c Config) *Service {
	c.Timing = c.Timing.withDefaults()
	return &Service{Config: c, program: newProgram(c.URL, c.Token), wake: make(chan struct{}, 1), stopped: make(chan struct{}),
		failing: map[uuid.UUID]time.Time{}}
}

// Wait waits until Run has returned, at most for d.
func (s *Service) Wait(d time.Duration) bool {
	if s == nil {
		return true
	}
	ctx, cancel := context.WithTimeout(context.Background(), d)
	defer cancel()
	select {
	case <-s.stopped:
		return true
	case <-ctx.Done():
		return false
	}
}
