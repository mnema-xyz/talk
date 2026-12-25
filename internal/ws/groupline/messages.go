package groupline

import (
	"encoding/json"

	"github.com/google/uuid"
)

// The messages of the media group; doc/talk-lead.md describes them and
// testdata/messages holds an example of each. Byte strings are standard base64.

// What a page sends. It enters with its voice_join, which carries an Enter.
const (
	KindProof    = "media_proof"
	KindOffer    = "media_offer"
	KindPropose  = "media_propose"
	KindCommit   = "media_commit" // the server sends a taken commit under the same name
	KindComplain = "media_complain"
	KindBeat     = "media_beat" // and so it relays a heartbeat
)

// What only the server sends.
const (
	KindRoom     = "media_room"
	KindRefused  = "media_refused"
	KindSeat     = "media_seat"
	KindLead     = "media_lead"
	KindProposal = "media_proposal"
	KindLater    = "media_later"
)

// FromPage and ToPage wrap every message on the socket. N counts what the
// server sent to this connection since it entered, from 1 and without a gap.
type FromPage struct {
	ChannelID uuid.UUID       `json:"channel_id" format:"uuid"`
	Body      json.RawMessage `json:"body"`
}

type ToPage struct {
	ChannelID uuid.UUID       `json:"channel_id" format:"uuid"`
	N         uint64          `json:"n"`
	Body      json.RawMessage `json:"body"`
}

// Enter is the group's part of a voice_join: the state the page holds, null
// when it holds none, and a new key package in case that state is not the
// current one.
type Enter struct {
	State   *Claim `json:"state"`
	Package []byte `json:"package"`
	// Link is the link over which a guest came, and Nil for a member. No page can say it: the server fills it in.
	Link uuid.UUID `json:"-"`
}

// Prove says that the page now holds a state.
type Prove struct {
	State Claim `json:"state"`
}

// Offer asks to be let in, with a new key package.
type Offer struct {
	Package []byte `json:"package"`
}

// Propose asks for the renewal of the sender's own key.
type Propose struct {
	Number   uint64 `json:"number"`
	Proposal []byte `json:"proposal"`
}

// Complain says that the page cannot follow the commit that led to Number.
type Complain struct {
	Number uint64 `json:"number"`
}

// Beat is a signed sign of life, relayed as it is.
type Beat struct {
	Heartbeat []byte `json:"heartbeat"`
}

// Add is a member a commit lets in, and the package it used for that.
type Add struct {
	User    uuid.UUID `json:"user_id" format:"uuid"`
	Package PackageID `json:"package_id"`
}

// Commit leads from the state Base to a next one. Without a Base it founds a
// group. The names of the members are for the server and for the others to
// compare with the content, which the server does not look into.
type Commit struct {
	Base    *Claim      `json:"base"`
	Next    Proof       `json:"next"`
	Commit  []byte      `json:"commit,omitempty"`
	Welcome []byte      `json:"welcome,omitempty"`
	Adds    []Add       `json:"adds,omitempty"`
	Removes []uuid.UUID `json:"removes,omitempty"`
	Renews  []uuid.UUID `json:"renews,omitempty"`
}

// Place is where the group stands: the current state's number, 0 when there is
// no group, and who leads. Lead is null while nobody leads.
type Place struct {
	Number uint64     `json:"number"`
	Lead   *uuid.UUID `json:"lead"`
}

// placed is the Place a message carries.
func (p Place) placed() Place { return p }

func (p Place) equal(o Place) bool {
	if p.Lead == nil || o.Lead == nil {
		return p.Number == o.Number && p.Lead == o.Lead
	}
	return p.Number == o.Number && *p.Lead == *o.Lead
}

// SeatStatus says whether the member of a seat is connected.
type SeatStatus string

const (
	SeatHere SeatStatus = "here"
	SeatHeld SeatStatus = "held" // its connection dropped; the seat is kept for a while
	SeatGone SeatStatus = "gone"
)

// SeatInfo is one seat in a Room. Package is there while the member waits to
// be let in, Proposal while it asks for the renewal of its key. OldKey says that
// the group has a key of a member that is not on the line: it has to be let in
// anew, or taken out. Guest marks one who came over a link.
type SeatInfo struct {
	User     uuid.UUID  `json:"user_id" format:"uuid"`
	Status   SeatStatus `json:"status" enums:"here,held,gone"`
	Guest    bool       `json:"guest,omitempty"`
	OldKey   bool       `json:"old_key,omitempty"`
	Package  []byte     `json:"package,omitempty"`
	Proposal []byte     `json:"proposal,omitempty"`
}

// Reason says why a commit was not taken.
type Reason string

const (
	NotCurrent  Reason = "not_current"   // it does not start from the current state
	NotLead     Reason = "not_lead"      // somebody else leads, and no work in it is overdue
	PackageGone Reason = "package_gone"  // it lets in with a package that does not wait any more
	StillHere   Reason = "still_here"    // it removes a member that is here and gives signs of life
	NothingToDo Reason = "nothing_to_do" // it does no work, and the last one like it was a moment ago
	TooLarge    Reason = "too_large"
	Malformed   Reason = "malformed" // it contradicts itself
)

// Room is everything a page has to know. It answers an Enter.
type Room struct {
	Run   Run        `json:"run"`
	Name  *Name      `json:"name,omitempty"`
	Seats []SeatInfo `json:"seats"`
	Place
}

// Seat tells that one seat changed. Guest, Package and OldKey as in SeatInfo.
type Seat struct {
	User    uuid.UUID  `json:"user_id" format:"uuid"`
	Status  SeatStatus `json:"status" enums:"here,held,gone"`
	Guest   bool       `json:"guest,omitempty"`
	OldKey  bool       `json:"old_key,omitempty"`
	Package []byte     `json:"package,omitempty"`
	Place
}

// Lead tells that only the place changed.
type Lead struct {
	Place
}

// Taken is a commit that was taken; the place names the state it led to. Its
// sender gets neither Commit nor Welcome back, who was let in gets the Welcome,
// all others the Commit. Base is 0 for the founding of a group.
type Taken struct {
	By      uuid.UUID   `json:"by" format:"uuid"`
	Base    uint64      `json:"base"`
	Name    Name        `json:"name"`
	Commit  []byte      `json:"commit,omitempty"`
	Welcome []byte      `json:"welcome,omitempty"`
	Adds    []Add       `json:"adds,omitempty"`
	Removes []uuid.UUID `json:"removes,omitempty"`
	Renews  []uuid.UUID `json:"renews,omitempty"`
	Place
}

// Refused tells a page that its commit was not taken, and why. Next names the
// commit, as its sender wrote it. What changed meanwhile the page was told before.
type Refused struct {
	Next   Proof  `json:"next"`
	Reason Reason `json:"reason" enums:"not_current,not_lead,package_gone,still_here,nothing_to_do,too_large,malformed"`
	Place
}

// Proposal relays a Propose.
type Proposal struct {
	User     uuid.UUID `json:"user_id" format:"uuid"`
	Number   uint64    `json:"number"`
	Proposal []byte    `json:"proposal"`
}

// Later says that the page's package is not kept, and when it may ask again.
type Later struct {
	WaitMS int64 `json:"wait_ms"`
}

// Heard relays a Beat.
type Heard struct {
	User      uuid.UUID `json:"user_id" format:"uuid"`
	Heartbeat []byte    `json:"heartbeat"`
}

// Message is one of the messages the server sends. It is the body of a realtime
// event: internal/events/registry describes the whole.
type Message interface{ EventName() string }

func (Room) EventName() string     { return KindRoom }
func (Refused) EventName() string  { return KindRefused }
func (Seat) EventName() string     { return KindSeat }
func (Lead) EventName() string     { return KindLead }
func (Taken) EventName() string    { return KindCommit }
func (Proposal) EventName() string { return KindProposal }
func (Later) EventName() string    { return KindLater }
func (Heard) EventName() string    { return KindBeat }
