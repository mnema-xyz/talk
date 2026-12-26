package wire

import (
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/events"
)

// Why a visit ended (GuestState.Ended).
const (
	GuestLeft       = "left"        // the guest ended it
	GuestRemoved    = "removed"     // somebody sent them away
	GuestLinkClosed = "link_closed" // the link was closed
	GuestTimeOver   = "time_over"   // it lasted as long as a visit can
	GuestAlone      = "nobody_here" // no member was in the Talk any more
	GuestSignedUp   = "signed_up"   // the guest is a member now
	GuestOver       = "over"        // anything else: the place is gone, or its link does not count any more
)

// GuestState tells a guest what they may do at their place, or that the visit
// is over (guest_state). It goes to guests only.
type GuestState struct {
	CanWrite bool   `json:"can_write"`
	CanReact bool   `json:"can_react"`
	CanSpeak bool   `json:"can_speak"`
	Ended    string `json:"ended,omitempty" enums:"left,removed,link_closed,time_over,nobody_here,signed_up,over"`
}

func (GuestState) EventName() string { return events.GuestState }

// GuestRequest is somebody who wants to come in through a link that asks
// (guest_request). It goes to the members who may answer right now, and comes
// again with the same id every few seconds while the question is open.
type GuestRequest struct {
	ID uuid.UUID `json:"id" format:"uuid"`
	// Name is what they call themselves: nobody has checked it.
	Name      string    `json:"name"`
	Scope     string    `json:"scope" enums:"talk,chat,post"`
	ChannelID uuid.UUID `json:"channel_id" format:"uuid"`
	// PostID is the forum post; only with the scope "post".
	PostID *uuid.UUID `json:"post_id,omitempty" format:"uuid"`
}

func (GuestRequest) EventName() string { return events.GuestRequest }

// GuestRequestDone takes a question back: it was answered, or nobody waits any
// more, or the member may not answer it any more (guest_request_done).
type GuestRequestDone struct {
	ID uuid.UUID `json:"id" format:"uuid"`
}

func (GuestRequestDone) EventName() string { return events.GuestRequestDone }

// GuestArrived says that a guest came into a chat or a forum post, and over
// whose link (guest_arrived): once for each visit, to the members who see the
// channel. It is no message.
type GuestArrived struct {
	ChannelID uuid.UUID  `json:"channel_id" format:"uuid"`
	User      GuestParty `json:"user"`
	LinkOwner GuestParty `json:"link_owner"`
	// PostID is the forum post; left out in a chat.
	PostID *uuid.UUID `json:"post_id,omitempty" format:"uuid"`
	At     time.Time  `json:"at" format:"date-time"`
}

func (GuestArrived) EventName() string { return events.GuestArrived }

// GuestParty is the guest or the member whose link it was.
type GuestParty struct {
	ID   uuid.UUID `json:"id" format:"uuid"`
	Name string    `json:"name"`
}

// GuestPause tells administrators that the guest links were paused, or that
// the pause was ended (guest_pause). Until is when it ends by itself.
type GuestPause struct {
	Active bool       `json:"active"`
	Until  *time.Time `json:"until,omitempty" format:"date-time"`
}

func (GuestPause) EventName() string { return events.GuestPause }
