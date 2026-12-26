package ws

import (
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/metrics"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/safego"
	"github.com/mnema-xyz/talk/v4/internal/sfu"
	"github.com/mnema-xyz/talk/v4/internal/ws/groupline"
	"github.com/pion/webrtc/v4"
)

// mediaProtocol is what a page's voice_join has to say as media: it knows the
// media group ordered by the server (doc/talk-lead.md).
const mediaProtocol = 2

// maxTalkMembers is how many members the media group of a Talk can have.
const maxTalkMembers = 150

// groupConn is a connection as the media group of its Talk sees it.
type groupConn struct{ c *Client }

func (g groupConn) Deliver(ev events.Event, message []byte) { g.c.deliver(frame{ev, message}) }
func (g groupConn) Close()                                  { g.c.closeSoon() }

// enterGroup lets c into the media group of the Talk it was just seated in.
func (h *Hub) enterGroup(c *Client, ch uuid.UUID, m groupline.Enter) {
	if c.visit != nil {
		m.Link = c.visit.Link.ID
	}
	id := h.groups.Enter(ch, c.User.ID, groupConn{c}, m, func() bool {
		cur := c.currentVoice() // none any more when another tab took the seat over meanwhile
		return cur != nil && *cur == ch
	})
	safego.Locked(&c.mu, func() { c.group = id })
}

// leaveGroup ends the member's place in the media group with the seat. No lock
// of the hub is held here: grouproom asks for the seat again.
func (h *Hub) leaveGroup(user, ch uuid.UUID) {
	h.groups.Gone(ch, user, func() bool { return h.inRoom(ch, user) })
}

// TalkMembersWithoutKey counts the members who are connected to a Talk and hear
// nobody, because they have had no key of its media group for a while.
func (h *Hub) TalkMembersWithoutKey() int { return h.groups.WithoutKey() }

// groupSeat is the Talk in whose media group c is, and its name there.
func (c *Client) groupSeat() (ch uuid.UUID, id groupline.Conn, ok bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.voiceCh == nil || c.group == 0 {
		return uuid.Nil, 0, false
	}
	return *c.voiceCh, c.group, true
}

// sawSign notes a sign of life. Only one that the page itself gave, not its
// browser, counts for the media group: a frozen page does not lead.
func (c *Client) sawSign(ofThePage bool) {
	ch, id, ok := c.groupSeat()
	if !ok {
		return
	}
	safego.Locked(&c.mu, func() { c.seen = time.Now() })
	if ofThePage {
		c.hub.groups.Seen(ch, id)
	}
}

// graceLeft is how long the seat of a connection that dropped is held. It
// counts from the last sign of life, so a link that was dead for long before
// anybody noticed gets nothing on top.
func (c *Client) graceLeft(grace time.Duration) time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	return grace - time.Since(c.seen)
}

// handleGroupMessage passes a message on to the media group of the Talk c is
// in. One for another Talk was on its way when c left that.
func (c *Client) handleGroupMessage(kind string, p clientEvent) {
	ch, id, ok := c.groupSeat()
	if !ok || ch != p.ChannelID || c.hub.groups.Receive(ch, id, kind, p.Body) != nil {
		metrics.MLSHandshakes.With("rejected").Inc()
		return
	}
	metrics.MLSHandshakes.With("relayed").Inc()
	metrics.MLSHandshakeBytes.Add(uint64(len(p.Body)))
}

// mediaLink is a media connection and the client it belongs to. A page keeps
// it when its WebSocket drops for a moment: the member stays audible, and the
// page's next WebSocket takes the link over.
type mediaLink struct {
	peer *sfu.Peer
	tab  string // the page that has the other end (Client.tab)
	// owner is who removes the peer from the SFU, and who is sent what it has
	// to say. The client of a dropped connection stays the owner until another
	// one takes the link over (handTo).
	owner atomic.Pointer[Client]
	// sendMu keeps what the peer has to say in order with a change of the owner.
	sendMu sync.Mutex
	// policyMu serialises applyMediaPolicy for this connection.
	policyMu sync.Mutex
}

func newMediaLink(c *Client, peer *sfu.Peer) *mediaLink {
	l := &mediaLink{peer: peer, tab: c.tabID()}
	l.owner.Store(c)
	return l
}

func (l *mediaLink) sendEvent(ev events.Event) {
	l.sendMu.Lock()
	defer l.sendMu.Unlock()
	if c := l.owner.Load(); c != nil {
		c.SendEvent(ev)
	}
}

// handTo makes c the owner after from, unless from is it no longer. The page is
// told that its connection goes on before anything that connection has to say:
// an offer that came first would be that of a new one (doc/talk-lead.md).
func (l *mediaLink) handTo(c, from *Client, ch uuid.UUID) bool {
	l.sendMu.Lock()
	defer l.sendMu.Unlock()
	if from == nil || !l.owner.CompareAndSwap(from, c) {
		return false
	}
	c.SendEvent(wire.WebrtcKept{ChannelID: ch})
	c.setLink(l)
	return true
}

func (c *Client) setLink(l *mediaLink) { safego.Locked(&c.mu, func() { c.media = l }) }

func (c *Client) link() *mediaLink {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.media
}

func (c *Client) peer() *sfu.Peer {
	if l := c.link(); l != nil {
		return l.peer
	}
	return nil
}

// endMedia ends the media connection l in ch, if c still owns it.
func (h *Hub) endMedia(c *Client, ch uuid.UUID, l *mediaLink) {
	if h.SFU != nil && l != nil && l.owner.CompareAndSwap(c, nil) {
		h.SFU.RemovePeer(ch, l.peer)
	}
}

// keepMedia keeps the media connection l of c, whose WebSocket dropped, for as
// long as the seat is held. It refuses for a connection the server itself
// ended (a sign-out, too many tabs): that member must not be heard any more.
func (h *Hub) keepMedia(key voiceKey, c *Client, l *mediaLink) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	// closed is set under h.mu when an account or a session ends, and so does
	// the page's next WebSocket become the owner (takeMediaLocked).
	if l == nil || l.owner.Load() != c || c.closed.Load() {
		return false
	}
	h.kept[key] = l
	h.watchKept(key, l, 0)
	return true
}

const (
	// keptLook is how often a kept media connection is looked at.
	keptLook = time.Second
	// keptSilent is after how many looks in a row at a silent one it ends. A
	// network that is just back gets the time to be noticed.
	keptSilent = 3
)

// watchKept ends the kept media connection l when nothing arrives on it any
// more: the page is gone and not only its WebSocket, and the others would look at
// the last picture of a shared screen until the seat ends. Any packet counts, and
// a browser answers the server's checks every other second, also for a page that
// only listens or is in the background. silent is how many looks found nothing.
func (h *Hub) watchKept(key voiceKey, l *mediaLink, silent int) {
	safego.AfterFunc("ws_kept_media", keptLook, safego.Crash, func() {
		isKept := false
		safego.Locked(h.mu.RLocker(), func() { isKept = h.kept[key] == l })
		if !isKept {
			return
		}
		if silent++; l.peer.Healthy() {
			silent = 0
		}
		if silent < keptSilent {
			h.watchKept(key, l, silent)
			return
		}
		c := l.owner.Load()
		h.endKeptMedia(func(o *Client) bool { return o == c })
	})
}

// takeMediaLocked lets c, which takes the seat, go on with the media connection
// its page still has: that of a dropped connection of the member, or that of the
// same page's earlier WebSocket whose end the server has not noticed yet. From
// here on c ends it if the join comes to nothing. unused is that of a dropped
// connection with which nobody goes on; the caller ends it once h.mu is free,
// which callers hold here.
func (h *Hub) takeMediaLocked(c *Client, key voiceKey, keep bool) (taken, unused *mediaLink) {
	goesOn := func(l *mediaLink, from *Client) bool {
		return keep && l.tab == c.tabID() && l.peer.MayRecover() && l.handTo(c, from, key.ch)
	}
	if l := h.kept[key]; l != nil {
		delete(h.kept, key)
		if goesOn(l, l.owner.Load()) {
			return l, nil
		}
		return nil, l
	}
	for o := range h.rooms[key.ch] {
		if l := o.link(); l != nil && o != c && o.User.ID == key.user && goesOn(l, o) {
			return l, nil
		}
	}
	return nil, nil
}

// joinSFU opens a media connection for c. It replaces the one the member has.
func (h *Hub) joinSFU(c *Client, chID uuid.UUID) (*mediaLink, error) {
	l := newMediaLink(c, nil)
	sendOffer := func(offer webrtc.SessionDescription) { l.sendEvent(WebrtcOffer(offer)) }
	sendICE := func(cand *webrtc.ICECandidateInit) { l.sendEvent((*WebrtcCandidate)(cand)) }
	var err error
	_, l.peer, err = h.SFU.Join(chID, c.User.ID, c.connID, sendOffer, sendICE)
	return l, err
}

// endKeptMedia ends the media of the dropped connections that match names. A
// held seat stays held.
func (h *Hub) endKeptMedia(match func(*Client) bool) {
	ended := map[voiceKey]*mediaLink{}
	safego.Locked(&h.mu, func() {
		for key, l := range h.kept {
			if c := l.owner.Load(); c != nil && match(c) {
				ended[key] = l
				delete(h.kept, key)
			}
		}
	})
	for key, l := range ended {
		h.endMedia(l.owner.Load(), key.ch, l)
	}
}

// applyKeptPolicy is applyMediaPolicy for the wanted users (nil: all) whose
// connection dropped: they are still heard.
func (h *Hub) applyKeptPolicy(want map[uuid.UUID]bool, snap *perm.Snapshot) {
	kept := map[voiceKey]*mediaLink{}
	safego.Locked(h.mu.RLocker(), func() {
		for key, l := range h.kept {
			if want == nil || want[key.user] {
				kept[key] = l
			}
		}
	})
	for key, l := range kept {
		h.applyLinkPolicy(l, key.ch, snap)
	}
}

// applyLinkPolicy is applyMediaPolicy for a media connection in ch.
func (h *Hub) applyLinkPolicy(l *mediaLink, ch uuid.UUID, snap *perm.Snapshot) {
	l.policyMu.Lock()
	defer l.policyMu.Unlock()
	c, peer := l.owner.Load(), l.peer
	if c == nil || peer == nil {
		return
	}
	fresh, ok := h.permSnapshot(ch)
	if ok {
		snap = fresh
	}
	denied := c.mediaDenied(snap, ch)
	if !ok {
		// The newest state is unknown: never widen what is denied, and enforce
		// again once permissions load.
		denied |= peer.DeniedSources()
		h.permRetry.add([]uuid.UUID{c.User.ID}, h.enforcePendingPermissions)
	}
	peer.SetDeniedSources(denied)
	if h.SFU == nil {
		return
	}
	if room := h.SFU.Room(ch); room != nil {
		for _, src := range []sfu.Source{sfu.SourceAudio, sfu.SourceScreen, sfu.SourceCamera} {
			if denied.Has(src) {
				room.RevokeUserSource(c.User.ID, src)
			}
		}
	}
}
