package ws

import (
	"encoding/json"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/sfu"
)

// announceScreenLayers tells the members of a voice room which layers a
// screen share consists of (empty once it ends), so viewers can label their
// quality choices.
func (h *Hub) announceScreenLayers(roomID, sharer uuid.UUID, layers []sfu.Layer) {
	if h.isClosed() {
		return
	}
	h.sendToVoiceRoom(roomID, screenLayersPayload(roomID, sharer, layers))
}

func screenLayersPayload(roomID, sharer uuid.UUID, layers []sfu.Layer) ScreenLayers {
	if layers == nil {
		layers = []sfu.Layer{} // [] rather than null on the wire
	}
	return ScreenLayers{ChannelID: roomID, UserID: sharer, Layers: layers}
}

// announceScreenQuality tells a viewer which layer of sharer's screen share it
// receives (layer -1 while none yet) and whether the server chooses it.
func (h *Hub) announceScreenQuality(roomID, viewer, sharer uuid.UUID, st sfu.QualityState) {
	h.sendToVoiceUser(roomID, viewer, wire.ScreenQuality{ChannelID: roomID, UserID: sharer, Layer: st.Layer, Auto: st.Auto})
}

// announceLayersWanted tells a sharer which of its layers some viewer needs.
func (h *Hub) announceLayersWanted(roomID, sharer uuid.UUID, layers []int) {
	if layers == nil {
		layers = []int{}
	}
	h.sendToVoiceUser(roomID, sharer, wire.ScreenLayersWanted{ChannelID: roomID, Layers: layers})
}

// announceCameraLayersWanted is announceLayersWanted for the layers of the
// sender's camera: the same event, marked with its source.
func (h *Hub) announceCameraLayersWanted(roomID, sharer uuid.UUID, layers []int) {
	if layers == nil {
		layers = []int{}
	}
	h.sendToVoiceUser(roomID, sharer, wire.ScreenLayersWanted{ChannelID: roomID, Layers: layers, Source: string(sfu.SourceCamera)})
}

// sendToVoiceUser sends to the connections of userID that are in chID's room.
func (h *Hub) sendToVoiceUser(chID, userID uuid.UUID, ev events.Event) {
	f, ok := newFrame(ev)
	if !ok {
		return
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	for c := range h.rooms[chID] {
		if c.User.ID == userID {
			c.deliver(f)
		}
	}
}

// handleLayers records the layers of the sender's screen share, or of its
// camera with "source": "camera": {layers: [{width, height, fps}, ...]}, best
// first.
func (c *Client) handleLayers(payload json.RawMessage) {
	var req struct {
		Layers []sfu.Layer `json:"layers"`
		Source string      `json:"source"`
	}
	if json.Unmarshal(payload, &req) != nil {
		return
	}
	room := c.currentRoom()
	if room == nil {
		return
	}
	set := room.SetScreenLayers
	if sfu.Source(req.Source) == sfu.SourceCamera {
		set = room.SetCameraLayers
	}
	if err := set(c.User.ID, req.Layers); err != nil {
		c.logger().Debug("sfu layers rejected", "user", c.User.ID, "source", req.Source, "err", err)
	}
}

// parseQuality reads the optional quality of a screen subscription: "auto" or
// the index of a layer.
func parseQuality(raw json.RawMessage) (layer int, present, ok bool) {
	if len(raw) == 0 || string(raw) == "null" {
		return 0, false, true
	}
	var name string
	if json.Unmarshal(raw, &name) == nil {
		return -1, true, name == "auto"
	}
	var index int
	if json.Unmarshal(raw, &index) != nil || index < 0 || index >= sfu.MaxLayers {
		return 0, true, false
	}
	return index, true, true
}

// maxCameraBatch is how many cameras one webrtc_subscribe may name. It keeps
// the payload under the cap for client events (about 40 characters an ID).
const maxCameraBatch = 16

// announceCamerasCapped tells a viewer whose cameras the server does not
// forward because the viewer asked for more than sfu.MaxViewerCameras.
func (h *Hub) announceCamerasCapped(roomID, viewer uuid.UUID, publishers []uuid.UUID) {
	if publishers == nil {
		publishers = []uuid.UUID{} // [] rather than null on the wire
	}
	h.sendToVoiceUser(roomID, viewer, wire.CamerasCapped{ChannelID: roomID, UserIDs: publishers})
}

type cameraBatchWire struct {
	Kind    string   `json:"kind"`
	UserIDs []string `json:"user_ids"`
	On      bool     `json:"on"`
}

// parseCameraBatch reads a webrtc_subscribe that names several cameras:
// {kind: "camera", user_ids: [...], on}. batch is false for any other
// payload (the single-publisher forms); ok is false for a malformed batch,
// which is dropped whole.
func parseCameraBatch(payload json.RawMessage, viewer uuid.UUID) (ids []uuid.UUID, on, batch, ok bool) {
	var wire cameraBatchWire
	if json.Unmarshal(payload, &wire) != nil || wire.UserIDs == nil {
		return nil, false, false, false
	}
	if wire.Kind != string(sfu.SourceCamera) || len(wire.UserIDs) == 0 || len(wire.UserIDs) > maxCameraBatch {
		return nil, false, true, false
	}
	for _, raw := range wire.UserIDs {
		id, valid := parsePublisher(false, raw, viewer)
		if !valid {
			return nil, false, true, false
		}
		ids = append(ids, id)
	}
	return ids, wire.On, true, true
}

// handleCameraBatch applies a batch of camera choices with one renegotiation.
func (c *Client) handleCameraBatch(ids []uuid.UUID, on bool) {
	room := c.activeVoiceRoom()
	if room == nil {
		return
	}
	if err := room.SubscribeCameras(c.User.ID, ids, on); err != nil {
		c.logger().Debug("sfu camera batch rejected", "user", c.User.ID, "err", err)
	}
}

// shareLogEvery is how often a connection's numbers of a shared screen reach
// the default log level: a member who says "it stutters" is heard of later, and
// at debug nothing would be left to judge it by.
const shareLogEvery = time.Minute

// shareDiag is what a page says about one video line. Codec and Limit go into
// the log only as values the browsers use.
type shareDiag struct {
	Dir     string   `json:"dir"`
	Screen  bool     `json:"screen"`
	Codec   string   `json:"codec"`
	Size    string   `json:"size"`
	Limit   string   `json:"limit"`
	HW      *bool    `json:"hw"`
	FPS     float64  `json:"fps"`
	Source  float64  `json:"src"`
	Kbps    *float64 `json:"kbps"` // nil in a page's first report, which has nothing to compare with
	Freezes float64  `json:"freezes"`
}

var shareCodecs = map[string]string{"video/VP8": "VP8", "video/VP9": "VP9", "video/H264": "H264", "video/H265": "H265", "video/AV1": "AV1"}

// logShares writes how a screen this page sends and one it watches are doing,
// each at most once per shareLogEvery: the picture, its rate, what holds it
// back and how often it froze. No name, no address, no content; the line
// carries the connection's id as every other. A guest's page is not logged.
func (c *Client) logShares(payload json.RawMessage, now time.Time) {
	var d struct {
		Video     []shareDiag `json:"video"`
		Available float64     `json:"avail"`
	}
	if c.visit != nil || json.Unmarshal(payload, &d) != nil {
		return
	}
	for _, dir := range []string{"out", "in"} {
		s := largestShare(d.Video, dir)
		if s == nil || now.Sub(c.sharesLogged[dir]) < shareLogEvery {
			continue
		}
		if c.sharesLogged == nil {
			c.sharesLogged = map[string]time.Time{}
		}
		c.sharesLogged[dir] = now
		width, height := s.size()
		attrs := []any{"codec", shareCodecs[s.Codec], "width", width, "height", height, "fps", logNumber(s.FPS), "kbps", logNumber(*s.Kbps)}
		if dir == "in" {
			c.logger().Info("shared screen watched", append(attrs, "freezes", logNumber(s.Freezes))...)
			continue
		}
		c.logger().Info("shared screen sent", append(attrs, "capture_fps", logNumber(s.Source), "limit", s.limit(),
			"available_kbps", logNumber(d.Available), "hardware", s.HW != nil && *s.HW)...)
	}
}

// largestShare is the screen with the most pixels in the given direction, of
// those that carry something now: a layer nobody needs is switched off.
func largestShare(video []shareDiag, dir string) *shareDiag {
	const flowing = 1 << 41 // more than the pixels of any size that is logged
	var best *shareDiag
	most := -1
	for i := range video {
		s := &video[i]
		if s.Dir != dir || !s.Screen || s.Kbps == nil {
			continue
		}
		w, h := s.size()
		rank := w * h
		if *s.Kbps > 0 {
			rank += flowing
		}
		if rank > most {
			best, most = s, rank
		}
	}
	return best
}

// size is the picture's width and height, zero when the page sent no size.
func (s *shareDiag) size() (width, height int) {
	w, h, _ := strings.Cut(s.Size, "x")
	width, _ = strconv.Atoi(w)
	height, _ = strconv.Atoi(h)
	return logNumber(float64(width)), logNumber(float64(height))
}

// limit is what the browser says holds the picture back.
func (s *shareDiag) limit() string {
	switch s.Limit {
	case "none", "cpu", "bandwidth", "other":
		return s.Limit
	}
	return ""
}

// logNumber keeps a page's number within what a line about media can say.
func logNumber(n float64) int { return int(min(max(n, 0), 1_000_000)) }
