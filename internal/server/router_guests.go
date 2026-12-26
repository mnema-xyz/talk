package server

import (
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/mnema-xyz/talk/v4/internal/guest"
	"github.com/mnema-xyz/talk/v4/internal/guestchat"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/safego"
	"github.com/mnema-xyz/talk/v4/internal/turnrelay"
)

// newGuests builds the guest links, the door and what is behind it.
func (c *components) newGuests() {
	c.guests = guest.New(guest.API{DB: c.d.DB, Perms: c.permSvc, Audit: c.auditLog, Live: c.liveControl(c.hub), Events: c.pub, Rooms: c.hub, Members: c.hub, Sessions: c.sessions,
		Limit:         httpx.NewRateLimiter(guest.RequestsPerMinute, time.Minute).Named("guest_link"),
		RetentionDays: c.cfg.GuestRetentionDays, AddressDays: c.cfg.GuestAddressDays})
	c.guestsIn = guestchat.New(guestchat.API{DB: c.d.DB, Perms: c.permSvc, Door: c.guests, Rooms: c.hub, Messages: c.chatH.Messages(), Media: c.mediaH, Emoji: c.emojiH, Live: c.hub})
	c.hub.Guests = c.guests
	c.addTap(c.guestsIn.Observe)
	if c.d.DB != nil {
		safego.Go("guest_sweep", safego.Crash, func() { c.guests.Run(c.ctx) })
	}
	safego.Go("guest_messages", safego.Crash, func() { c.guestsIn.Run(c.ctx) })
}

// startGuestCleanUp begins to forget guests of the past. It comes after
// wirePersonalData: from then on an erasure knows what every package keeps.
func (c *components) startGuestCleanUp() {
	c.guests.Eraser = c.account
	if c.d.DB != nil {
		safego.Go("guest_clean_up", safego.Crash, func() { c.guests.RunCleanUp(c.ctx) })
	}
}

func (c *components) mountGuests(api chi.Router) {
	c.guests.MountGuests(api, func(in chi.Router) {
		c.guestsIn.Mount(in)
		in.Get("/webrtc/config", c.guestWebRTCConfig)
		in.Get("/ws", c.hub.HandleGuestWebSocket)
	})
}

// guestWebRTCConfig handles GET /api/guest/webrtc/config.
//
// @Summary ICE servers for a guest in a Talk
// @Description For guests of a Talk only: STUN servers, and the relay built into the server while it runs, with credentials that end with the visit. Never those of an external relay, which could not be taken back.
// @ID getGuestWebrtcConfig
// @Tags Guests
// @Produce json
// @Success 200 {object} ICEConfig "ICE configuration."
// @Header 200 {string} Cache-Control "no-store"
// @Failure 401 {object} httpx.ErrorResponse "UNAUTHORIZED: no visit is running."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: the visit is not in a Talk, or guest links are not available."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guest/webrtc/config [get]
func (c *components) guestWebRTCConfig(w http.ResponseWriter, r *http.Request) {
	v := guest.From(r.Context())
	if v.Visit.Link.Kind != perm.GuestTalk {
		httpx.WriteError(w, httpx.ErrNotFound("route not found"))
		return
	}
	ice := []IceServer{}
	if len(c.cfg.WebRTCSTUNURLs) > 0 {
		ice = append(ice, IceServer{URLs: c.cfg.WebRTCSTUNURLs})
	}
	sess := turnrelay.Session{ID: v.SessionID, TokenVersion: v.TokenVersion, Expires: v.SessionEnds}
	if relay := builtinTURN(c.cfg, c.d.TURN, v.ID, sess); relay != nil {
		ice = append(ice, *relay)
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, ICEConfig{ICEServers: ice})
}

// guestPagePrefix is where a guest link points to: /j/{code}.
const guestPagePrefix = "/j/"

// guestTags are the same for every code: the page looks nothing up, so a link
// preview learns nothing from it and a code cannot be tried there.
func (s *sharePages) guestTags() pageTags {
	return pageTags{title: shareProduct, description: shareTagline, image: s.abs(shareIcon), noindex: true}
}

// isGuestPage reports whether the path is the page of a guest link. While no
// kind of link works there is none, and the path is like any other.
func isGuestPage(path string) bool {
	return perm.AnyGuestsOpen() && strings.HasPrefix(path, guestPagePrefix)
}
