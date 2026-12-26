package ws

import (
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/sfu"
)

// ServerInfo is the payload of the server_info event every connection gets
// first. Browsers compare Version with the version their page was built as
// and offer a reload when they differ. ScreenLayers is how many layers of a
// screen share the SFU takes (absent without media, or before layers
// existed): a browser sends the lower layers only on lines the server offers
// for them.
type ServerInfo struct {
	Version      string `json:"version"`
	ScreenLayers int    `json:"screen_layers,omitempty"`
	// CameraLayers is the same for a camera (absent on a server without
	// camera layers): a browser declares and sends camera layers only then.
	CameraLayers int `json:"camera_layers,omitempty"`
}

func (ServerInfo) EventName() string { return events.ServerInfo }

// serverInfo reports "dev" for a hub without a version (tests, go run).
func (h *Hub) serverInfo() ServerInfo {
	info := ServerInfo{Version: h.Version}
	if info.Version == "" {
		info.Version = "dev"
	}
	if h.SFU != nil {
		info.ScreenLayers = sfu.MaxLayers
		info.CameraLayers = sfu.MaxLayers
	}
	return info
}

// Stats is a point-in-time count of the hub's live state (admin System tab).
type Stats struct {
	// Connections are open WebSockets (a user may have several tabs).
	Connections int `json:"connections"`
	// OnlineUsers are distinct users with at least one connection.
	OnlineUsers int `json:"online_users"`
	// Sessions are distinct client sessions of members among open WebSockets.
	Sessions int `json:"sessions"`
	// VoiceRooms and VoiceParticipants are the calls as members see them
	// (including users within the reconnect grace period).
	VoiceRooms        int `json:"voice_rooms"`
	VoiceParticipants int `json:"voice_participants"`
}

// Stats counts connections, online users, active sessions and voice participants.
func (h *Hub) Stats() Stats {
	h.mu.RLock()
	defer h.mu.RUnlock()
	st := Stats{Connections: len(h.clients), OnlineUsers: len(h.online)}
	sessions := make(map[string]struct{})
	for c := range h.clients {
		if c.visit != nil {
			continue
		}
		if c.sessionID != "" {
			sessions["web:"+c.sessionID] = struct{}{}
		} else {
			sessions["user:"+c.User.ID.String()] = struct{}{}
		}
	}
	st.Sessions = len(sessions)
	for _, users := range h.voice {
		if len(users) == 0 {
			continue
		}
		st.VoiceRooms++
		st.VoiceParticipants += len(users)
	}
	return st
}
