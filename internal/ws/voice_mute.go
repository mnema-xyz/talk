package ws

import (
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/safego"
)

// sendToVoiceRoom sends an event to the connections currently in chID's room.
func (h *Hub) sendToVoiceRoom(chID uuid.UUID, ev events.Event) {
	f, ok := newFrame(ev)
	if !ok {
		return
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	for c := range h.rooms[chID] {
		c.deliver(f)
	}
}

func (h *Hub) isMuted(userID, chID uuid.UUID) bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	st := h.voiceMute[voiceKey{userID, chID}]
	return st.Muted || st.Deafened
}

// setMuteState records c's mute/deafen state and tells everyone, so the
// microphone and headphone marks show on their avatar. Deafened implies muted.
func (h *Hub) setMuteState(c *Client, st MuteState) {
	cur := c.currentVoice()
	if cur == nil {
		return
	}
	if st.Deafened {
		st.Muted = true
	}
	key := voiceKey{c.User.ID, *cur}
	changed := false
	safego.Locked(&h.mu, func() {
		// Without a seat a leave or kick got in between: a mark written now
		// would outlive the stay and be announced with the next one.
		if _, seated := h.voice[key.ch][key.user]; seated {
			changed = h.voiceMute[key] != st
			h.voiceMute[key] = st
		}
	})
	if !changed {
		return
	}
	c.emitApplicationEvent(wire.VoiceMuteState{ChannelID: *cur, UserID: c.User.ID, Muted: st.Muted, Deafened: st.Deafened}, false, nil, *cur)
	if st.Muted && c.speakingChanged(false, time.Now()) {
		c.emitApplicationEvent(wire.VoiceSpeaking{ChannelID: *cur, UserID: c.User.ID, Active: false}, false, cur, uuid.Nil)
	}
}

// endSpeaking takes c's speaking ring in chID down when c loses its place there
// while the member stays listed: no leave tells the room. The ring stays when
// another connection of theirs there is speaking.
func (h *Hub) endSpeaking(c *Client, chID uuid.UUID) {
	if !c.speakingChanged(false, time.Now()) || h.speakingIn(c.User.ID, chID) {
		return
	}
	c.emitApplicationEvent(wire.VoiceSpeaking{ChannelID: chID, UserID: c.User.ID, Active: false}, false, &chID, uuid.Nil)
}

// speakingIn reports whether a connection of userID in chID is speaking.
func (h *Hub) speakingIn(userID, chID uuid.UUID) bool {
	for _, c := range h.clientsOf(userID) {
		c.mu.Lock()
		speaks := c.speaking && c.voiceCh != nil && *c.voiceCh == chID
		c.mu.Unlock()
		if speaks {
			return true
		}
	}
	return false
}
