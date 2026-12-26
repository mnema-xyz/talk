package ws

import (
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/ws/groupline"
)

// guestMaySend is the one list of what counts when a guest sends it. The rest
// is dropped.
func guestMaySend(place perm.GuestKind, eventType string) bool {
	switch eventType {
	case events.ClientPing:
		return true
	case events.ClientTyping: // not in a post: the event names only the channel
		return place == perm.GuestTalk || place == perm.GuestChat
	case events.ClientVoiceJoin, events.ClientVoiceLeave, events.ClientVoiceSpeaking, events.ClientVoiceMuteState,
		events.ClientWebrtcAnswer, events.ClientWebrtcCandidate, events.ClientWebrtcDiag, events.ClientWebrtcRequestKeyframe,
		events.ClientWebrtcSubscribe, events.ClientWebrtcLayers, events.ClientTalkReaction,
		events.ClientMediaProof, events.ClientMediaOffer, events.ClientMediaPropose, events.ClientMediaCommit,
		events.ClientMediaComplain, events.ClientMediaBeat:
		return place == perm.GuestTalk
	}
	return false
}

// maySend reports whether an event of this connection is looked at.
func (c *Client) maySend(eventType string) bool {
	return c.visit == nil || guestMaySend(c.visit.Link.Kind, eventType)
}

// guestData is what a guest is sent of a frame, nil for nothing.
func guestData(v *perm.GuestVisit, seated bool, f frame) []byte {
	cut, ok := guestEvent(v, seated, f.ev)
	switch {
	case !ok:
		return nil
	case cut == nil:
		return f.data
	}
	return encode(cut)
}

// guestEvent is the one list of what a guest is sent. A type that is not named
// here does not exist for guests. cut is what they get in its place, nil when
// they get the event as it is. seated: they have a seat in their Talk. Nobody
// listens or reads there unseen, so without one a guest of a Talk is sent only
// what is about themselves.
func guestEvent(v *perm.GuestVisit, seated bool, ev events.Event) (cut events.Event, ok bool) {
	inTalk := v.Link.Kind == perm.GuestTalk
	switch ev.EventName() {
	case events.ServerInfo, events.Pong, events.Kicked, events.GuestState:
		return nil, true
	case events.VoiceKicked: // also the answer to a join that was refused
		return nil, inTalk
	case events.GuestMessageCreate, events.GuestMessageUpdate, events.GuestMessageDelete, events.GuestMessageReaction:
		return nil, !inTalk || seated // made for each guest by package guestchat, of messages they see
	}
	if !inTalk || !seated {
		return nil, false
	}
	if isForOnePage(ev) {
		return nil, true
	}
	if talk, ok := talkOf(ev); ok {
		return nil, talk == v.Link.Channel
	}
	return cutForGuest(v.Link.Channel, ev)
}

// isForOnePage names the events of a Talk that only ever go to a connection
// they concern: what its own media and its seat need.
func isForOnePage(ev events.Event) bool {
	switch ev.(type) {
	case WebrtcOffer, *WebrtcCandidate,
		groupline.Room, groupline.Refused, groupline.Seat, groupline.Lead, groupline.Taken, groupline.Proposal, groupline.Heard, groupline.Later:
		return true
	}
	return false
}

// talkOf names the Talk of an event that the guests in it get as it is.
func talkOf(ev events.Event) (uuid.UUID, bool) {
	switch e := ev.(type) {
	case wire.WebrtcKept:
		return e.ChannelID, true
	case wire.VoiceLeave:
		return e.ChannelID, true
	case wire.VoiceSpeaking:
		return e.ChannelID, true
	case wire.VoiceMuteState:
		return e.ChannelID, true
	case wire.MediaState:
		return e.ChannelID, true
	case ScreenLayers:
		return e.ChannelID, true
	case wire.ScreenQuality:
		return e.ChannelID, true
	case wire.TalkReaction:
		return e.ChannelID, true
	}
	return uuid.Nil, false
}

// cutForGuest leaves of an event what concerns the guest's Talk, and of the
// people in it what a guest may know.
func cutForGuest(talk uuid.UUID, ev events.Event) (events.Event, bool) {
	switch e := ev.(type) {
	case wire.Typing:
		return nil, e.ChannelID == talk && e.InTalk
	case VoiceJoin:
		e.User = guestSeat(e.User)
		return e, e.ChannelID == talk
	case VoiceSnapshot:
		out := VoiceSnapshot{}
		if room, ok := e[talk]; ok {
			out[talk] = make(map[uuid.UUID]VoiceUser, len(room))
			for id, u := range room {
				out[talk][id] = guestSeat(u)
			}
		}
		return out, true
	case VoiceRooms:
		started := map[uuid.UUID]time.Time{}
		if at, ok := e.Started[talk]; ok {
			started[talk] = at
		}
		return VoiceRooms{Now: e.Now, Started: started}, true
	}
	return nil, false
}

// guestSeat is somebody in a Talk as a guest knows them, filled field by field:
// what a profile gains later stays out.
func guestSeat(u VoiceUser) VoiceUser {
	return VoiceUser{JoinedAt: u.JoinedAt, MuteState: u.MuteState,
		User: auth.User{ID: u.ID, DisplayName: u.DisplayName, AvatarURL: auth.GuestMediaURL(u.AvatarURL), IsGuest: u.IsGuest, Role: auth.RoleUser}}
}
