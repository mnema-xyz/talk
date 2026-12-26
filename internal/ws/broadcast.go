package ws

import (
	"log/slog"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

type Event struct {
	Type    string `json:"type"`
	Payload any    `json:"payload"`
}

func encode(ev events.Event) []byte {
	data, err := events.Marshal(ev)
	if err != nil {
		slog.Error("encode ws event", "type", ev.EventName(), "err", err)
		return nil
	}
	return data
}

// frame is an event on its way to connections. data is what members get,
// encoded once for all of them.
type frame struct {
	ev   events.Event
	data []byte
}

func newFrame(ev events.Event) (frame, bool) {
	data := encode(ev)
	return frame{ev, data}, data != nil
}

// tapped shows a published event to the hub's Tap.
func (h *Hub) tapped(channel uuid.UUID, ev events.Event) {
	if h.Tap != nil {
		h.Tap(channel, ev)
	}
}

// dmTapped shows an event of a direct message conversation to the hub's DMTap.
func (h *Hub) dmTapped(channel uuid.UUID, ev events.Event) {
	if h.DMTap != nil {
		h.DMTap(channel, ev)
	}
}

// Broadcast sends an event to every connected client.
func (h *Hub) Broadcast(ev events.Event) {
	f, ok := newFrame(ev)
	if !ok {
		return
	}
	h.tapped(uuid.Nil, ev)
	if u, ok := auth.UserUpdateOf(ev); ok {
		h.applyUserUpdate(u)
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	for c := range h.clients {
		c.deliver(f)
	}
}

// SendToUsers sends an event to all sessions of the given users.
func (h *Hub) SendToUsers(userIDs []uuid.UUID, ev events.Event) {
	f, ok := newFrame(ev)
	if !ok {
		return
	}
	want := make(map[uuid.UUID]bool, len(userIDs))
	for _, id := range userIDs {
		want[id] = true
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	for c := range h.clients {
		if want[c.User.ID] {
			c.deliver(f)
		}
	}
}

// BroadcastPerm sends an event to every connection whose user holds all of need
// server-wide right now (the Owner always). A permission state that cannot be
// loaded fails closed: nobody receives the event.
func (h *Hub) BroadcastPerm(need perm.Set, ev events.Event) {
	f, ok := newFrame(ev)
	if !ok {
		return
	}
	snap, ok := h.permSnapshot(uuid.Nil)
	if !ok {
		return
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	for c := range h.clients {
		if snap.Global(c.subject()).Has(need) {
			c.deliver(f)
		}
	}
}
