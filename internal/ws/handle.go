package ws

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/metrics"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/sfu"
	"github.com/mnema-xyz/talk/v4/internal/ws/groupline"
	"github.com/pion/webrtc/v4"
)

// clientEvent is the part of a client frame every handler may read.
type clientEvent struct {
	ChannelID uuid.UUID `json:"channel_id"`
	Active    bool      `json:"active"`
	Idle      bool      `json:"idle"`
	Takeover  bool      `json:"takeover"`
	Resume    bool      `json:"resume"`
	Tab       string    `json:"tab"`
	T         float64   `json:"t"`
	// Media and Group are the media group's part of a voice_join, Body the
	// content of its other messages (doc/talk-lead.md).
	Media int             `json:"media"`
	Group json.RawMessage `json:"group"`
	Body  json.RawMessage `json:"body"`
	// KeepMedia says that the page still has its media connection (joinMode.keep).
	KeepMedia bool `json:"keep_media"`
}

func (c *Client) handle(eventType string, payload json.RawMessage) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	var p clientEvent
	_ = json.Unmarshal(payload, &p)

	switch eventType {
	case events.ClientPing:
		c.SendEvent(wire.Pong{T: p.T})
	case events.ClientPresenceIdle:
		c.hub.setIdle(c, p.Idle)
	case events.ClientVoiceJoin:
		c.handleVoiceJoin(ctx, p)
	case events.ClientVoiceLeave:
		c.handleVoiceLeave(p)
	case events.ClientTyping:
		c.handleTyping(ctx, p.ChannelID)
	case events.ClientVoiceSpeaking:
		c.handleSpeaking(p.Active)
	case events.ClientVoiceMuteState:
		var st MuteState
		if json.Unmarshal(payload, &st) == nil {
			c.hub.setMuteState(c, st)
		}
	case events.ClientStageHand:
		c.handleStageHand(payload)
	case events.ClientStageTalkPower:
		c.handleStageTalkPower(payload)
	case events.ClientTalkReaction:
		c.handleTalkReaction(ctx, payload)
	case events.ClientWebrtcAnswer:
		c.handleAnswer(payload)
	case events.ClientWebrtcCandidate:
		c.handleCandidate(payload)
	case events.ClientWebrtcDiag:
		c.handleDiag(payload)
	case events.ClientWebrtcRequestKeyframe:
		c.handleRequestKeyframe(payload)
	case events.ClientWebrtcSubscribe:
		c.handleSubscribe(payload)
	case events.ClientWebrtcLayers:
		c.handleLayers(payload)
	case events.ClientWebrtcScreenshareStart:
		// The sharer's own screen is on (again) and needs a fresh keyframe for
		// its viewers (DispatchKeyframe would ask for the videos the sharer watches).
		if room := c.currentRoom(); room != nil {
			room.SourceStarted(c.User.ID, sfu.SourceScreen)
		}
	case events.ClientWebrtcScreenshareStop:
		c.removeOwnSource(sfu.SourceScreen)
	case events.ClientWebrtcCameraStop:
		c.removeOwnSource(sfu.SourceCamera)
	default:
		if isGroupEvent(eventType) {
			c.handleGroupMessage(eventType, p)
		}
	}
}

// ownKeyframeSource reads the optional {source} of webrtc_request_keyframe:
// "screen" or "camera" says that the sender's own video of that source is on
// (it started, or changed size or device) and asks for a keyframe of it;
// without it the request is for the videos the sender watches.
func ownKeyframeSource(payload json.RawMessage) (sfu.Source, bool) {
	var req struct {
		Source string `json:"source"`
	}
	if json.Unmarshal(payload, &req) != nil {
		return "", false
	}
	switch sfu.Source(req.Source) {
	case sfu.SourceScreen:
		return sfu.SourceScreen, true
	case sfu.SourceCamera:
		return sfu.SourceCamera, true
	}
	return "", false
}

func (c *Client) handleRequestKeyframe(payload json.RawMessage) {
	room := c.currentRoom()
	if room == nil {
		return
	}
	if source, own := ownKeyframeSource(payload); own {
		room.SourceStarted(c.User.ID, source)
		return
	}
	room.DispatchKeyframe(c.User.ID)
}

// currentRoom is the SFU room c is seated in, or nil when it is in none, the
// SFU is off.
func (c *Client) currentRoom() *sfu.Room {
	cur := c.currentVoice()
	if cur == nil || c.hub.SFU == nil {
		return nil
	}
	return c.hub.SFU.Room(*cur)
}

func (c *Client) removeOwnSource(source sfu.Source) {
	if room := c.currentRoom(); room != nil {
		room.RemoveUserSource(c.User.ID, source)
	}
}

// isTabID reports whether id can name a page (Client.tab).
func isTabID(id string) bool { return id != "" && len(id) <= 64 }

func (c *Client) handleVoiceJoin(ctx context.Context, p clientEvent) {
	h := c.hub
	channelID := p.ChannelID
	if !c.mayEnter(channelID) {
		c.SendEvent(wire.VoiceKicked{ChannelID: channelID, Reason: "missing_permission"})
		return
	}
	if !h.voiceGate.take(c.User.ID, time.Now()) || !c.mayMove() {
		// Over the join/leave allowance: refused, and the client ends
		// the attempt on voice_kicked. The reason lets it say "try again in a
		// moment" instead of announcing a removal.
		metrics.WSDropped.With("voice_churn").Inc()
		c.SendEvent(wire.VoiceKicked{ChannelID: channelID, Reason: kickVoiceBusy})
		return
	}
	if p.Media != mediaProtocol || !isTabID(p.Tab) { // a page from before the group: also before it opens a Talk from a lobby
		c.SendEvent(wire.VoiceKicked{ChannelID: channelID, Reason: kickMediaUnavailable})
		return
	}
	c.setTab(p.Tab)
	ch, err := h.voiceChannel(ctx, channelID)
	if err != nil {
		// Never silent: the page would wait for its media connection forever, as after a restart, which ends every temporary Talk.
		if !errors.Is(err, core.ErrChannelNotFound) {
			c.logger().Warn("voice join refused, the Talk could not be looked up", "user", c.User.Username, "channel", channelID, "err", err)
		}
		c.SendEvent(wire.VoiceKicked{ChannelID: channelID, Reason: missingTalk(err)})
		return
	}
	if ch.IsLobby && h.Lobby != nil {
		h.enterLobby(c, ch)
		return
	}
	enter, err := groupline.DecodeEnter(p.Group)
	if err != nil {
		c.SendEvent(wire.VoiceKicked{ChannelID: channelID, Reason: kickMediaUnavailable})
		return
	}
	if !c.noteJoinTime(ctx) {
		c.SendEvent(wire.VoiceKicked{ChannelID: channelID, Reason: kickMediaUnavailable})
		return
	}
	h.enterVoice(c, ch, joinMode{takeover: p.Takeover, resume: p.Resume && !p.Takeover, enter: enter, keep: p.KeepMedia})
}

// handleVoiceLeave ends the seat of c. A leave is always honoured, but it
// spends from the same allowance as joins, so leave/join cycles stay bounded.
func (c *Client) handleVoiceLeave(p clientEvent) {
	c.hub.voiceGate.take(c.User.ID, time.Now())
	noSeat := c.currentVoice() == nil
	if !noSeat {
		c.mayMove()
	}
	c.hub.leaveCurrentVoice(c)
	if noSeat && p.ChannelID != uuid.Nil && isTabID(p.Tab) {
		c.hub.leaveLostVoice(c.User.ID, p.ChannelID, p.Tab, c.logger())
	}
}

func (c *Client) handleTyping(ctx context.Context, channelID uuid.UUID) {
	if !c.allowTyping(channelID, time.Now()) {
		return
	}
	// Only someone who could send a message shows as typing, and only to
	// those who can see the channel.
	if c.canTypeInChannel(channelID) && c.mayMakeNoise() {
		cur := c.currentVoice()
		c.emitApplicationEvent(wire.Typing{ChannelID: channelID, UserID: c.User.ID, InTalk: cur != nil && *cur == channelID}, true, nil, channelID)
	}
}

func (c *Client) canTypeInChannel(channelID uuid.UUID) bool {
	if c.visit != nil {
		return c.guestMayType(channelID)
	}
	snap, ok := c.hub.permSnapshot(channelID)
	if !ok || !channelKnown(snap, channelID) {
		return false
	}
	return c.can(snap, channelID, perm.ViewChannel|perm.SendMessages)
}

func (c *Client) handleSpeaking(active bool) {
	cur := c.currentVoice()
	if cur == nil {
		return
	}
	// A muted or deafened member is never shown as speaking, nor one whose
	// voice the SFU drops (no Speak, or no talk power in a Stage).
	active = active && !c.hub.isMuted(c.User.ID, *cur) && c.mayBeHeard(*cur)
	if c.speakingChanged(active, time.Now()) {
		c.emitApplicationEvent(wire.VoiceSpeaking{ChannelID: *cur, UserID: c.User.ID, Active: active}, false, cur, uuid.Nil)
	}
}

// mayBeHeard reports whether the permissions let c's voice reach the Talk ch.
func (c *Client) mayBeHeard(ch uuid.UUID) bool {
	snap, ok := c.hub.permSnapshot(ch)
	return ok && !c.mediaDenied(snap, ch).Has(sfu.SourceAudio)
}

func (c *Client) handleAnswer(payload json.RawMessage) {
	var answer webrtc.SessionDescription
	if json.Unmarshal(payload, &answer) != nil {
		return
	}
	peer := c.peer()
	if peer == nil {
		return
	}
	waiting := peer.PC.SignalingState() == webrtc.SignalingStateHaveLocalOffer
	err := peer.SetAnswer(answer)
	switch {
	case err == nil:
	case !waiting:
		c.logger().Debug("sfu ignored answer without pending offer", "user", c.User.ID, "err", err)
	case peer.PC.SignalingState() == webrtc.SignalingStateHaveLocalOffer:
		c.logger().Warn("sfu set remote description, the offer is sent again", "user", c.User.ID, "err", err)
	default:
		// Pion took the answer and failed on it afterwards: nothing is sent again.
		c.logger().Warn("sfu applied the answer only in part", "user", c.User.ID, "err", err)
	}
}

func (c *Client) handleCandidate(payload json.RawMessage) {
	var cand webrtc.ICECandidateInit
	if json.Unmarshal(payload, &cand) != nil {
		return
	}
	c.logger().Debug("sfu remote candidate", "user", c.User.Username, "candidate", cand.Candidate)
	if peer := c.peer(); peer != nil {
		// Held until the answer is applied; a rejected candidate is
		// logged by the SFU with its reason (rate-limited).
		_ = peer.AddRemoteCandidate(cand)
	}
}

// handleDiag logs a browser's own view of its voice connection, for
// troubleshooting.
func (c *Client) handleDiag(payload json.RawMessage) {
	if len(payload) > payloadCap(events.ClientWebrtcDiag) || !c.allowDiag(time.Now()) || !c.mayMakeNoise() {
		return
	}
	// A browser whose ICE failed is the operator's lead for "no audio": it
	// is logged at warn so the default level shows it, together with the
	// candidate types it gathered and how many ICE servers it had.
	var d struct {
		ICE     string `json:"ice"`
		Event   string `json:"event"`
		Lines   int    `json:"lines"`
		Renewal int    `json:"renewal"`
	}
	level := slog.LevelDebug
	if json.Unmarshal(payload, &d) == nil {
		if d.ICE == "failed" {
			level = slog.LevelWarn
		}
		// Shown at the default level as well, because nobody else learns that a call mended itself. It says how often
		// that happens and not to whom, and once per connection: a renewal always brings the page a new one.
		if d.Event == "dead_lines" && !c.deadLinesLogged {
			c.deadLinesLogged = true
			slog.Warn("webrtc lines carried nothing, a page renewed its call", "lines", d.Lines, "renewal", d.Renewal)
		}
	}
	if d.Event == "stream" {
		c.logShares(payload, time.Now())
	}
	c.logger().Log(context.Background(), level, "webrtc client diag", "user", c.User.Username, "diag", json.RawMessage(payload))
}

// channelKnown reports whether the channel exists. The permission snapshot
// knows which do, so no query is needed per typing notice.
func channelKnown(snap *perm.Snapshot, ch uuid.UUID) bool {
	return snap.KnowsChannel(ch) || snap.KnowsDM(ch)
}
