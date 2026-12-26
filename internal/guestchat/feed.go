package guestchat

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/chat/messages"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/guest"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// Live is the guests with an open connection (implemented by the WebSocket hub).
type Live interface {
	// GuestsAt lists the connected guests of a channel's links.
	GuestsAt(ch uuid.UUID) []uuid.UUID
	SendToUsers(ids []uuid.UUID, ev events.Event)
	// ReconnectGuests has the pages of a channel's guests connect again and
	// read the messages anew.
	ReconnectGuests(ch uuid.UUID)
}

// The messages of a place reach its guests here and nowhere else: the hub
// passes no event of a member's message to a guest.

// MessageCreate, MessageUpdate, MessageDelete and MessageReaction are the
// events about messages a guest sees.
type (
	MessageCreate Message
	MessageUpdate Message
	// MessageDelete says that a message is gone (guest_message_delete).
	MessageDelete struct {
		ID uuid.UUID `json:"id" format:"uuid"`
	}
	// MessageReaction carries all reactions of a message (guest_message_reaction).
	MessageReaction Reactions
)

func (MessageCreate) EventName() string   { return events.GuestMessageCreate }
func (MessageUpdate) EventName() string   { return events.GuestMessageUpdate }
func (MessageDelete) EventName() string   { return events.GuestMessageDelete }
func (MessageReaction) EventName() string { return events.GuestMessageReaction }

const (
	// feedQueue is how many events may wait. One that finds it full has the
	// guests read again: nobody misses a message without a word.
	feedQueue = 1024
	// feedTimeout bounds what one event asks the database for.
	feedTimeout = 5 * time.Second
)

type published struct {
	channel uuid.UUID
	ev      events.Event
}

// Observe takes the events about messages in channels with guests (a tap of
// the hub). It never blocks.
func (a *API) Observe(ch uuid.UUID, ev events.Event) {
	switch ev.(type) {
	case *core.MessageCreate, *core.MessageUpdate, wire.MessageDelete, messages.ReactionResult:
	default:
		return
	}
	if len(a.Live.GuestsAt(ch)) == 0 {
		return
	}
	select {
	case a.feed <- published{ch, ev}:
	default:
		a.Live.ReconnectGuests(ch)
	}
}

// Run tells the guests about messages, one after the other, until ctx ends.
func (a *API) Run(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case p := <-a.feed:
			if err := a.tell(ctx, p); err != nil && ctx.Err() == nil {
				slog.Warn("tell guests about a message, they read again", "channel", p.channel, "err", err)
				a.Live.ReconnectGuests(p.channel)
			}
		}
	}
}

// tell sends each guest what they get of one event. Who is a guest, and what
// they see, is asked now and not when the event was published.
func (a *API) tell(ctx context.Context, p published) error {
	ctx, cancel := context.WithTimeout(ctx, feedTimeout)
	defer cancel()
	snap, err := a.Perms.Snapshot(ctx)
	if err != nil {
		return err
	}
	for _, id := range a.Live.GuestsAt(p.channel) {
		visit, _, ok := snap.Guest(id)
		if !ok {
			continue
		}
		v := &guest.Visitor{ID: id, Visit: visit}
		if !a.fromSeat(v) {
			continue
		}
		ev, err := a.forGuest(ctx, v, p.ev)
		if err != nil {
			return err
		}
		if ev != nil {
			a.Live.SendToUsers([]uuid.UUID{id}, ev)
		}
	}
	return nil
}

// forGuest is what one guest gets of an event, nil for nothing.
func (a *API) forGuest(ctx context.Context, v *guest.Visitor, ev events.Event) (events.Event, error) {
	switch e := ev.(type) {
	case *core.MessageCreate:
		m, err := a.showOne(ctx, v, (*core.Message)(e))
		if m == nil {
			return nil, err
		}
		return MessageCreate(*m), nil
	case *core.MessageUpdate:
		m, err := a.showOne(ctx, v, (*core.Message)(e))
		if m == nil {
			return nil, err
		}
		return MessageUpdate(*m), nil
	case wire.MessageDelete:
		if v.Visit.Sees(seenRef(e.ID, e.ChannelID, e.ParentID, e.CreatedAt)) {
			return MessageDelete{ID: e.ID}, nil
		}
	case messages.ReactionResult:
		if v.Visit.Sees(seenRef(e.MessageID, e.ChannelID, e.ParentID, e.CreatedAt)) {
			return MessageReaction{MessageID: e.MessageID, Reactions: reactionsFor(v.ID, e.Reactions)}, nil
		}
	}
	return nil, nil
}

func (a *API) showOne(ctx context.Context, v *guest.Visitor, m *core.Message) (*Message, error) {
	out, err := a.Show(ctx, v, []core.Message{*m})
	if err != nil || len(out) == 0 {
		return nil, err
	}
	return &out[0], nil
}

func seenRef(id, ch uuid.UUID, parent *uuid.UUID, at time.Time) perm.SeenMessage {
	out := perm.SeenMessage{ID: id, Channel: ch, CreatedAt: at}
	if parent != nil {
		out.Parent = *parent
	}
	return out
}
