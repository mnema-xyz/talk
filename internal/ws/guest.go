package ws

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/safego"
)

// Guests (internal/guest) have a socket of their own. It is the members' code
// behind two lists (guest_events.go): what a guest may send, and what a guest
// is sent. They are not online, have no presence and no profile here.

// GuestDoor is what the hub asks about guests (implemented by guest.API).
type GuestDoor interface {
	Authenticator
	SessionClaimer
	// GuestAlive reports whether the visit goes on, and notes that the guest
	// is there.
	GuestAlive(ctx context.Context, id uuid.UUID, tokenVersion int) (bool, error)
	// GuestsLeft notes that the last connections of these guests ended now.
	GuestsLeft(ctx context.Context, ids ...uuid.UUID)
	// MakeNoise charges the link for what others hear or see of its guests
	// besides messages.
	MakeNoise(link uuid.UUID) error
	// MayMove charges a join or a leave to the link.
	MayMove(link uuid.UUID) error
	// EndSoon ends visits without waiting for the database. The hub calls it
	// before it takes the guests out and tells them (EndGuest).
	EndSoon(why string, ids ...uuid.UUID)
}

// guestAliveEvery is how often the visit behind a socket is checked and its
// sign of life noted. A guest without one for two minutes gives up their place
// to the next (guest.absentAfter), so one that fails must not matter.
const guestAliveEvery = 45 * time.Second

// maxGuestSockets is how many connections one guest has: the page, and the
// one it had before a reload.
const maxGuestSockets = 2

// HandleGuestWebSocket handles GET /api/guest/ws.
//
// @Summary Connect to the realtime gateway as a guest
// @Description For guests only, with the guest cookie; the frames look like those of GET /api/ws, and anything not named here is dropped in both directions.
// @Description
// @Description Server to client, everywhere: `server_info`, `pong`, `guest_state` `{can_write, can_react, can_speak, ended?}` (first, and whenever it changes; with `ended` the visit is over and the server closes the connection), `kicked` `{reason}`, `guest_message_create` and `guest_message_update` (a GuestMessage), `guest_message_delete` `{id}`, `guest_message_reaction` `{message_id, reactions}`; only for messages the guest sees.
// @Description
// @Description A guest of a Talk is sent, and may send, all but `server_info`, `pong`, `guest_state`, `kicked`, `voice_kicked` and their client side only while they have a seat in it, also one that is held after a short drop: nobody listens or reads there without standing in its list. Taking the seat is answered with `voice_snapshot` and `voice_rooms`, and what they read of the chat begins there; after leaving it begins anew.
// @Description
// @Description Server to client, in a Talk also, and only about that Talk: `voice_snapshot`, `voice_rooms`, `voice_state_update`, `voice_speaking`, `voice_mute_state`, `voice_kicked`, `webrtc_offer`, `webrtc_candidate`, `webrtc_kept`, `webrtc_media_state`, `screen_layers`, `screen_quality`, `talk_reaction`, `typing` (of people in the Talk) and the `media_*` of the media group. People have an id, a display name, a picture and `is_guest`, nothing else.
// @Description
// @Description Client to server: `ping`; in a chat and a Talk `typing`; in a Talk also `voice_join` (their own Talk only), `voice_leave`, `voice_speaking`, `voice_mute_state`, `webrtc_answer`, `webrtc_candidate`, `webrtc_diag`, `webrtc_request_keyframe`, `webrtc_subscribe`, `webrtc_layers`, `talk_reaction` and the `media_*`. Limits are half of a member's; the guests of a link share an allowance for reactions, typing and diagnostics (10, then one every 5 seconds) and another of the same size for joining and leaving. `voice_join` is answered with `voice_kicked` and the reason `nobody_here` in a Talk without a member for two minutes; guests who are left alone that long are ended.
// @ID connectGuestWebSocket
// @Tags Guests
// @Produce json
// @Param Upgrade header string true "Must be websocket." Enums(websocket)
// @Success 101 "Switching Protocols; the connection is now a WebSocket."
// @Failure 401 {object} httpx.ErrorResponse "UNAUTHORIZED: no visit is running."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: guest links are not available."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Failure 503 {object} httpx.ErrorResponse "UNAVAILABLE: server shutting down."
// @Router /api/guest/ws [get]
func (h *Hub) HandleGuestWebSocket(w http.ResponseWriter, r *http.Request) {
	if h.Guests == nil {
		httpx.WriteError(w, httpx.ErrNotFound("route not found"))
		return
	}
	h.connect(w, r, h.Guests)
}

// visitOf is the visit behind a connection that came through door: nil for a
// member. It is false for a guest who may be nowhere.
func (h *Hub) visitOf(door Authenticator, id uuid.UUID) (*perm.GuestVisit, bool) {
	if h.Guests == nil || door != Authenticator(h.Guests) {
		return nil, true
	}
	snap, ok := h.permSnapshot(uuid.Nil)
	if !ok {
		return nil, false
	}
	v, _, ok := snap.Guest(id)
	return &v, ok
}

// noteJoinTime reads when the join of a guest begins: from there on they read
// the chat. Messages carry the database's time, so it must not be ours. It
// reports false when the database does not say.
func (c *Client) noteJoinTime(ctx context.Context) bool {
	if c.visit == nil {
		return true
	}
	c.joinedAt = time.Now()
	if c.hub.DB == nil {
		return true
	}
	if err := c.hub.DB.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&c.joinedAt); err != nil {
		c.logger().Warn("voice join of a guest refused, no time from the database", "err", err)
		return false
	}
	return true
}

// noteReadsLocked starts what a guest reads with a new seat. One that was held
// for them goes on; endPresence ends it with the seat. Callers hold h.mu.
func (h *Hub) noteReadsLocked(c *Client, key voiceKey) {
	if _, held := h.guestReads[key]; c.visit != nil && !held {
		h.guestReads[key] = c.joinedAt
	}
}

// GuestSeat reports since when a guest reads the chat of the Talk ch: since they
// took the seat they have, or that is held for them. It is false without one.
func (h *Hub) GuestSeat(ch, id uuid.UUID) (since time.Time, ok bool) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	since, ok = h.guestReads[voiceKey{id, ch}]
	return since, ok
}

// showTalk tells a guest who just took a seat who is in the Talk, which they
// were not told before. A member knows it from the greeting.
func (h *Hub) showTalk(c *Client, ch uuid.UUID) {
	if c.visit == nil {
		return
	}
	snap, ok := h.permSnapshot(ch)
	if !ok {
		snap = deniedSnapshot
	}
	c.SendEvent(VoiceSnapshot(visibleTo(c, snap, h.voiceSnapshot())))
	c.SendEvent(h.voiceRooms(c, snap))
}

// mayMakeNoise charges something others hear or see of a guest to the link.
func (c *Client) mayMakeNoise() bool {
	return c.visit == nil || c.hub.Guests.MakeNoise(c.visit.Link.ID) == nil
}

// mayMove charges a join or a leave of a guest to the link.
func (c *Client) mayMove() bool {
	return c.visit == nil || c.hub.Guests.MayMove(c.visit.Link.ID) == nil
}

// mayEnter reports whether a guest may ask for a seat in ch at all: in the Talk
// of their link. Every other one gets one answer, whether it exists or not.
func (c *Client) mayEnter(ch uuid.UUID) bool {
	return c.visit == nil || c.visit.Link.Channel == ch
}

// guestMayType reports whether c, a guest, may write at ch. Channel answers
// nothing for a guest of a chat (see perm/guest.go).
func (c *Client) guestMayType(ch uuid.UUID) bool {
	snap, ok := c.hub.permSnapshot(ch)
	if !ok || c.visit.Link.Channel != ch || c.visit.Link.Kind == perm.GuestTalk && !c.atTalk.Load() {
		return false
	}
	_, p, ok := snap.Guest(c.User.ID)
	return ok && p.Has(perm.SendMessages)
}

// noteGuestsLeft notes the last sign of guests whose connections ended.
func (h *Hub) noteGuestsLeft(ids ...uuid.UUID) {
	if h.Guests == nil || len(ids) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	h.Guests.GuestsLeft(ctx, ids...)
}

// GuestsAt lists the guests of a channel's links who have a connection.
func (h *Hub) GuestsAt(ch uuid.UUID) []uuid.UUID {
	h.mu.RLock()
	defer h.mu.RUnlock()
	var out []uuid.UUID
	seen := map[uuid.UUID]bool{}
	for c := range h.guests {
		if c.visit.Link.Channel == ch && !seen[c.User.ID] {
			seen[c.User.ID] = true
			out = append(out, c.User.ID)
		}
	}
	return out
}

// ReconnectGuests closes the connections of a channel's guests who missed a
// message: their pages connect again and read what is there.
func (h *Hub) ReconnectGuests(ch uuid.UUID) {
	for _, c := range h.guestClients() {
		if c.visit.Link.Channel == ch {
			c.closeSoon()
		}
	}
}

func (h *Hub) guestClients() []*Client {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := make([]*Client, 0, len(h.guests))
	for c := range h.guests {
		out = append(out, c)
	}
	return out
}

// checkGuests looks at every guest again after a change of permissions. What
// they hold hangs on the maker of their link and on the channel, so a change
// that names nobody of them can end their visits.
func (h *Hub) checkGuests() {
	for _, c := range h.guestClients() {
		h.checkGuest(c)
	}
}

// checkGuest tells c what the guest may do now, or takes them out when that is
// nothing any more. It reads the permissions under toldMu, so what is told last
// is the newest. Whoever is connected came in before, so a state read now knows
// them; one that cannot be read ends nobody and is asked for again.
func (h *Hub) checkGuest(c *Client) {
	c.toldMu.Lock()
	defer c.toldMu.Unlock()
	snap, ok := h.permSnapshot(uuid.Nil)
	if !ok {
		h.permRetry.add([]uuid.UUID{c.User.ID}, h.enforcePendingPermissions)
		return
	}
	_, p, ok := snap.Guest(c.User.ID)
	if !ok {
		h.Guests.EndSoon(wire.GuestOver, c.User.ID) // before they hear of it
		h.EndGuest(c.User.ID, wire.GuestOver)
		return
	}
	st := wire.GuestState{CanWrite: p.Has(perm.SendMessages), CanReact: p.Has(perm.AddReactions), CanSpeak: p.Has(perm.Connect | perm.Speak)}
	if c.told == nil || *c.told != st {
		c.told = &st
		c.SendEvent(st)
	}
}

// EndGuest takes a guest out at once: what they send counts no longer, they
// are sent nothing but why, and their seat in a Talk and its media are gone.
// Whoever ends the visit closes their connections a moment later
// (DisconnectUser), when the notice is out. For a member it does nothing, also
// for one who was a guest once.
func (h *Hub) EndGuest(id uuid.UUID, why string) {
	var talks []uuid.UUID
	safego.Locked(h.mu.RLocker(), func() {
		h.silenceGuestLocked(id, encode(wire.GuestState{Ended: why}))
		for ch, room := range h.voice {
			if room[id].IsGuest {
				talks = append(talks, ch)
			}
		}
	})
	for _, ch := range talks {
		h.kickUserFromChannel(id, ch, "")
	}
}

// CloseGuest closes the connections of a guest, and leaves those of the member
// they became alone.
func (h *Hub) CloseGuest(id uuid.UUID) {
	for _, c := range h.guestClients() {
		if c.User.ID == id {
			c.closeSoon()
		}
	}
}

// silenceGuestLocked stops the connections of a guest, open or still opening,
// from acting and from being sent anything after notice. Callers hold h.mu.
func (h *Hub) silenceGuestLocked(id uuid.UUID, notice []byte) {
	for c := range h.pending {
		if c.User.ID == id && c.visit != nil {
			c.ending.Store(true)
		}
	}
	for c := range h.guests {
		if c.User.ID != id {
			continue
		}
		c.ending.Store(true)
		if c.toldEnd.CompareAndSwap(false, true) {
			c.queue(notice)
		}
	}
}

// Guests are never alone in a Talk for long: nobody would see what goes on.

// DefaultGuestsAlone is how long guests may be in a Talk without a member.
const DefaultGuestsAlone = 2 * time.Minute

// kickNobodyHere answers the join of a guest while guests were left alone.
const kickNobodyHere = "nobody_here"

// aloneGuests is a Talk in which guests were without a member since. It is
// kept until a member comes, so going out and in again buys no more time.
type aloneGuests struct {
	since time.Time
	timer *time.Timer // nil while no guest is there
}

func (a *aloneGuests) stop() {
	if a.timer != nil {
		a.timer.Stop()
		a.timer = nil
	}
}

// noteCompanyLocked follows who is in ch after somebody came or went: which
// guests have a seat, and whether they are alone. Callers hold h.mu.
func (h *Hub) noteCompanyLocked(ch uuid.UUID) {
	for c := range h.guests {
		if c.visit.Link.Channel == ch {
			_, seated := h.voice[ch][c.User.ID]
			c.atTalk.Store(seated)
		}
	}
	h.noteAloneLocked(ch)
}

func (h *Hub) noteAloneLocked(ch uuid.UUID) {
	guests, members := 0, 0
	for _, u := range h.voice[ch] {
		if u.IsGuest {
			guests++
		} else {
			members++
		}
	}
	a := h.alone[ch]
	switch {
	case members > 0:
		h.forgetAloneLocked(ch)
	case guests == 0:
		if a != nil {
			a.stop()
		}
	case a == nil || a.timer == nil:
		if a == nil {
			a = &aloneGuests{since: time.Now()}
			h.alone[ch] = a
		}
		a.timer = safego.AfterFunc("ws_guests_alone", time.Until(a.since.Add(h.GuestsAlone)), safego.Crash, func() { h.endAlone(ch, a) })
	}
}

func (h *Hub) forgetAloneLocked(ch uuid.UUID) {
	if a := h.alone[ch]; a != nil {
		a.stop()
		delete(h.alone, ch)
	}
}

// leftAloneLocked reports whether c is a guest and ch had no member for too
// long. Callers hold h.mu.
func (h *Hub) leftAloneLocked(c *Client, ch uuid.UUID) bool {
	a := h.alone[ch]
	return c.visit != nil && a != nil && time.Since(a.since) >= h.GuestsAlone
}

// endAlone ends the guests in ch unless a member came meanwhile.
func (h *Hub) endAlone(ch uuid.UUID, a *aloneGuests) {
	var ids []uuid.UUID
	safego.Locked(&h.mu, func() {
		if h.closed || h.alone[ch] != a {
			return
		}
		a.timer = nil
		for id := range h.voice[ch] {
			ids = append(ids, id)
		}
	})
	if len(ids) == 0 {
		return
	}
	slog.Info("guests were left alone in a Talk", "channel", ch, "guests", len(ids))
	if h.Guests != nil {
		h.Guests.EndSoon(wire.GuestAlone, ids...) // before they hear of it
	}
	for _, id := range ids {
		h.EndGuest(id, wire.GuestAlone)
	}
}
