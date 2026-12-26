// Package guest holds guest links: the short addresses through which people
// without an account come into one Talk, one chat or one forum post. What a
// guest may see and do is decided by package perm (perm/guest.go); this
// package makes, lists and closes the links and ends visits.
//
// The code of a link is all it takes to come in. It is shown to the member
// who made the link and to nobody else: it never stands in a log line, an
// error, an audit entry or the path of a request.
package guest

import (
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/audit"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// The numbers of guest links.
const (
	// codeLength signs of codeAlphabet are a code (guest_links.code checks the
	// same): 54^8 possible ones, about 46 bits.
	codeLength = 8

	defaultHours  = 4
	defaultGuests = 10
	maxGuests     = 10

	// maxLive is how many links of one member may be open at once,
	// maxLiveManager the same for holders of Manage invites, and maxPerHour how
	// many each of them may make in an hour.
	maxLive        = 3
	maxLiveManager = 20
	maxPerHour     = 10

	// maxAtPlace is how many guests may be at one place at once, over all links.
	maxAtPlace = 10
	// newWindow, newPerLink and newPerPlace bound how many come in, so nobody
	// can come and go for ever; newPerAddress an hour and maxPerAddress at once
	// hold for one address and one link.
	newWindow     = 10 * time.Minute
	newPerLink    = 20
	newPerPlace   = 30
	newPerAddress = 10
	maxPerAddress = 3
	// absentAfter is how long a guest must be without a sign before they give
	// up their place to somebody who finds it full.
	absentAfter = 2 * time.Minute

	// maxVisit is how long a visit lasts at most, maxAbsence how long it goes
	// on without a sign of the guest.
	maxVisit   = 12 * time.Hour
	maxAbsence = 30 * time.Minute

	// RequestsPerMinute is how often one member may ask for a new link,
	// refusals included: each request that gets that far waits for the lock
	// of the settings and holds a database connection meanwhile.
	RequestsPerMinute = 10
)

// lifetimes are the hours a link may last.
var lifetimes = []int{1, defaultHours, 24}

// Live ends connections (implemented by the WebSocket hub, with the relay in
// front of it).
type Live interface{ DisconnectUser(id uuid.UUID) }

// Rooms says who is in a Talk and takes guests out (implemented by the
// WebSocket hub).
type Rooms interface {
	VoiceMembers(ch uuid.UUID) []uuid.UUID
	// GuestSeat reports since when a guest has the seat they hold in a Talk, by
	// the database's clock; false without one.
	GuestSeat(ch, id uuid.UUID) (since time.Time, ok bool)
	// CloseGuest closes the connections of a guest, and none of the member they
	// became.
	CloseGuest(id uuid.UUID)
	// EndGuest takes a guest out of the Talk and tells them why. Their
	// connections do nothing any more; closing them is Live's. It leaves
	// members alone, also those who were guests once.
	EndGuest(id uuid.UUID, why string)
}

// API serves the routes about guest links and the door the guests come
// through.
type API struct {
	DB    *db.Pool
	Perms *perm.Service
	Audit *audit.Log
	Live  Live
	// Events tells members who came and who became a member, and administrators
	// of a pause; nil: nobody.
	Events events.Publisher
	// Limit throttles making links per member (nil: unlimited, for tests).
	Limit *httpx.RateLimiter
	// Sessions signs and reads the cookie of the guests.
	Sessions *auth.Sessions
	// Rooms answers who is in a Talk; nil: nobody, and then no guest comes in.
	Rooms Rooms
	// Members gets the questions of links that ask; nil: nobody does.
	Members Members
	// Eraser forgets the guests whose visit is long over (RunCleanUp).
	Eraser Eraser
	// RetentionDays > 0 erases visits that ended that long ago; 0 keeps them.
	RetentionDays int
	// AddressDays is how long a guest's address outlasts the visit; 0: it is
	// never stored.
	AddressDays int

	proofs  *proofs
	tickets *tickets
	waiting *waiting
	// lookEvery is how often the waiting place is tidied.
	lookEvery time.Duration
	doors     doorLimits
	visits    visitLimits
	noise     *linkBudget
	moves     *linkBudget
	files     *linkBudget
	ending    *endings
	// failed is what one run of the clean-up leaves to the next.
	failed *failures
	// started is when this server began to see connections: nobody counts as
	// absent from before.
	started time.Time
}

// New returns a ready to mount. It panics without Perms.
func New(a API) *API {
	perm.Must(a.Perms, "guest links")
	a.proofs, a.tickets = newProofs(), newTickets()
	a.waiting, a.lookEvery = newWaiting(), questionsEvery
	a.doors, a.visits = newDoorLimits(), newVisitLimits()
	a.noise = newLinkBudget(noiseBurst, noiseBurst*noiseEvery)
	a.moves = newLinkBudget(noiseBurst, noiseBurst*noiseEvery)
	a.files = newLinkBudget(fileBytes, fileWindow)
	a.ending, a.failed = newEndings(), &failures{until: map[uuid.UUID]time.Time{}}
	a.started = time.Now()
	return &a
}

// Mount registers the routes of the members (RequireUser applies). What a
// member may share is asked per request.
func (a *API) Mount(r chi.Router) {
	open := r.With(whileOpen)
	open.Get("/me/guest-links", httpx.Handle(a.listLinks))
	open.Get("/channels/{channelID}/guests", httpx.Handle(a.getChannelGuests))
	open.Delete("/guest-links/{id}", httpx.Handle(a.deleteLink))
	open.Delete("/guests/{userID}", httpx.Handle(a.removeGuest))
	open.Post("/guest-requests/{id}", httpx.Handle(a.answerQuestion))
	open.Get("/guests/{userID}/membership", httpx.Handle(a.getMembership))
	open.Put("/guests/{userID}/membership", httpx.Handle(a.putMembership))
	open.Delete("/guests/{userID}/membership", httpx.Handle(a.deleteMembership))
	if a.Limit != nil {
		open = open.With(a.Limit.By(auth.UserKey))
	}
	open.Post("/guest-links", httpx.Handle(a.createLink))
}

// MountAdmin registers the routes of the Owner and the Administrators.
func (a *API) MountAdmin(r chi.Router) {
	admin := r.With(auth.RequirePerm(a.Perms, perm.Administrator), whileOpen)
	admin.Get("/guests", httpx.Handle(a.adminOverview))
	admin.Put("/guests/settings", httpx.Handle(a.putSettings))
	admin.Delete("/guests/{userID}", httpx.Handle(a.eraseGuestNow))
	admin.Put("/raid/guests", httpx.Handle(a.putPause))
}

// whileOpen answers like a route that does not exist until the first kind of
// guest link works.
func whileOpen(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !perm.AnyGuestsOpen() {
			httpx.WriteError(w, httpx.ErrNotFound("route not found"))
			return
		}
		next.ServeHTTP(w, r)
	})
}
