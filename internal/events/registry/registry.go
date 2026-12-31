// Package registry lists every realtime event type of the server and derives
// the schema of their JSON from the Go types (api/events.json). The web app
// generates its event types from that file, so the two cannot drift.
//
// A new event type must be added to All; TestEveryEventTypeIsRegistered fails
// otherwise.
package registry

import (
	"reflect"
	"slices"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/bot"
	"github.com/mnema-xyz/talk/v4/internal/chat/blocks"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/chat/dm"
	"github.com/mnema-xyz/talk/v4/internal/chat/messages"
	"github.com/mnema-xyz/talk/v4/internal/chat/saved"
	"github.com/mnema-xyz/talk/v4/internal/communityevents"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/guestchat"
	"github.com/mnema-xyz/talk/v4/internal/later"
	"github.com/mnema-xyz/talk/v4/internal/poll"
	"github.com/mnema-xyz/talk/v4/internal/round"
	"github.com/mnema-xyz/talk/v4/internal/ws"
	"github.com/mnema-xyz/talk/v4/internal/ws/groupline"
)

// Entry is one event type. Payload is set when the event is a domain type
// under another name (core.MessageCreate is a core.Message): the schema then
// describes, or refers to, that type.
type Entry struct {
	Event   events.Event
	Payload any
}

// shape returns the Go type whose JSON the entry sends.
func (e Entry) shape() reflect.Type {
	if e.Payload != nil {
		return reflect.TypeOf(e.Payload)
	}
	t := reflect.TypeOf(e.Event)
	if t.Kind() == reflect.Pointer {
		return t.Elem()
	}
	return t
}

// All is every event type the server publishes.
func All() []Entry {
	return slices.Concat(members(), messageEvents(), channels(), talks(), mediaGroup(), moderation(), others(), guests())
}

// Members and presence.
func members() []Entry {
	return []Entry{
		{Event: auth.UserUpdate{}, Payload: auth.User{}},
		{Event: wire.UserDisabled{}},
		{Event: auth.MemberJoined{}, Payload: auth.User{}},
		{Event: ws.PresenceUpdate{}},
		{Event: ws.PresenceSnapshot{}},
		{Event: wire.MemberStatsChanged{}},
		{Event: wire.SystemNoticesChanged{}},
	}
}

// Messages.
func messageEvents() []Entry {
	return []Entry{
		{Event: (*core.MessageCreate)(nil), Payload: core.Message{}},
		{Event: (*core.MessageUpdate)(nil), Payload: core.Message{}},
		{Event: wire.MessageDelete{}},
		{Event: wire.VoiceText{}},
		{Event: messages.ReactionResult{}},
		{Event: messages.PinsChanged{}},
		{Event: wire.PinRemoved{}},
		{Event: poll.Update{}},
		{Event: round.Update{}},
		{Event: wire.Typing{}},
		{Event: wire.ThreadFollowUpdated{}},
		{Event: wire.ReadStateMarked{}},
		{Event: wire.ReadStateUnread{}},
		{Event: wire.ReadStateCounts{}},
		{Event: wire.ReadStateChannelRefresh{}},
		{Event: wire.ReadStateRefresh{}},
		{Event: saved.SavedUpdated{}},
		{Event: bot.InteractionResponse{}},
		{Event: bot.InteractionModal{}},
		{Event: wire.InteractionDeferred{}},
	}
}

// Channels.
func channels() []Entry {
	return []Entry{
		{Event: wire.ChannelsChanged{}},
		{Event: wire.ForumTagsChanged{}},
	}
}

// Talks.
func talks() []Entry {
	return []Entry{
		{Event: ws.VoiceJoin{}},
		{Event: wire.VoiceLeave{}},
		{Event: ws.VoiceSnapshot{}},
		{Event: ws.VoiceRooms{}},
		{Event: wire.VoiceKicked{}},
		{Event: wire.VoiceSpeaking{}},
		{Event: wire.VoiceMuteState{}},
		{Event: wire.UserStats{}},
		{Event: wire.MediaState{}},
		{Event: wire.ScreenViewers{}},
		{Event: ws.ScreenLayers{}},
		{Event: wire.ScreenQuality{}},
		{Event: wire.ScreenLayersWanted{}},
		{Event: wire.CamerasCapped{}},
		{Event: ws.WebrtcOffer{}},
		{Event: (*ws.WebrtcCandidate)(nil)},
		{Event: wire.WebrtcKept{}},
		{Event: wire.TalkMoved{}},
		{Event: wire.TalkLeader{}},
		{Event: wire.TalkReaction{}},
		{Event: wire.StageHand{}},
		{Event: wire.StageTalkPower{}},
		{Event: dm.DMCallRing{}},
		{Event: dm.DMCallEnd{}},
	}
}

// inTalk is how a message of the media group reaches a page (groupline.ToPage):
// n counts what the connection was sent since it came in.
type inTalk[B any] struct {
	ChannelID uuid.UUID `json:"channel_id" format:"uuid"`
	N         uint64    `json:"n"`
	Body      B         `json:"body"`
}

func told[B events.Event](body B) Entry { return Entry{Event: body, Payload: inTalk[B]{}} }

// The media group of a Talk (doc/talk-lead.md).
func mediaGroup() []Entry {
	return []Entry{
		told(groupline.Room{}),
		told(groupline.Refused{}),
		told(groupline.Seat{}),
		told(groupline.Lead{}),
		told(groupline.Taken{}),
		told(groupline.Proposal{}),
		told(groupline.Heard{}),
		told(groupline.Later{}),
	}
}

// Moderation and administration.
func moderation() []Entry {
	return []Entry{
		{Event: wire.ModerationNotice{}},
		{Event: wire.AutomodTimeoutNotice{}},
		{Event: wire.MessageDeletedNotice{}},
		{Event: wire.MessagesDeletedNotice{}},
		{Event: wire.MemberTimeout{}},
		{Event: wire.Kicked{}},
		{Event: wire.RolesChanged{}},
		{Event: wire.PermissionsChanged{}},
		{Event: wire.MemberRolesChanged{}},
		{Event: wire.ReportsOpen{}},
		{Event: wire.GuestRequest{}},
		{Event: wire.GuestRequestDone{}},
		{Event: wire.SystemUpdate{}},
	}
}

// About guests; from GuestState on what only guests are sent (GET /api/guest/ws).
func guests() []Entry {
	return []Entry{
		{Event: wire.GuestArrived{}},
		{Event: wire.GuestPause{}},
		{Event: wire.GuestState{}},
		{Event: guestchat.MessageCreate{}, Payload: guestchat.Message{}},
		{Event: guestchat.MessageUpdate{}, Payload: guestchat.Message{}},
		{Event: guestchat.MessageDelete{}},
		{Event: guestchat.MessageReaction{}, Payload: guestchat.Reactions{}},
	}
}

// Everything else.
func others() []Entry {
	return []Entry{
		{Event: ws.ServerInfo{}},
		{Event: wire.Pong{}},
		{Event: wire.EmojiChanged{}},
		{Event: wire.CommunityUpdated{}},
		{Event: blocks.BlockUpdated{}},
		{Event: dm.DMCreated{}, Payload: dm.DirectMessage{}},
		{Event: dm.DMMemberAdded{}, Payload: dm.DMMemberChange{}},
		{Event: dm.DMMemberRemoved{}, Payload: dm.DMMemberChange{}},
		{Event: dm.DMPrefsUpdated{}},
		{Event: later.ReminderEvent{}},
		{Event: later.ScheduledEvent{}},
		{Event: (*communityevents.EventUpdate)(nil), Payload: communityevents.CommunityEvent{}},
		{Event: communityevents.EventDeletePayload{}},
		{Event: communityevents.EventReminderPayload{}},
		{Event: communityevents.SignupNoticePayload{}},
		{Event: communityevents.CommentPayload{}},
		{Event: communityevents.CommentNoticePayload{}},
	}
}
