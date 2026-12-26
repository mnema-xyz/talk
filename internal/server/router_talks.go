package server

import (
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/chat/dm"
	"github.com/mnema-xyz/talk/v4/internal/chat/talks"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/safego"
	"github.com/mnema-xyz/talk/v4/internal/talknotice"
)

// newTalks wires Create-a-Talk lobbies: the hub opens a temporary Talk when a
// member joins a lobby, and the manager follows who is in it through the
// hub's join/leave hook (next to the audit log's).
func (c *components) newTalks() {
	d := c.d
	m := talks.NewTalkManager(&talks.TalkManager{
		DB: d.DB, Events: c.pub, Perms: c.permSvc, Audit: c.auditLog, Voice: c.hub,
		CreateLimit: httpx.NewRateLimiter(talks.TalksPerWindow, talks.TalkWindow).Named("talk_create"),
	})
	if d.Store != nil {
		m.Objects = d.Store
	}
	safego.Go("talk_manager", safego.Crash, func() { m.Run(c.ctx) })
	c.hub.Lobby = m
	audited := c.hub.Presence
	calls := dm.NewDMCalls(&dm.DMCalls{DB: d.DB, Events: c.pub, Online: c.chatH.Online, Members: c.hub.VoiceMembers})
	safego.Go("dm_calls", safego.Crash, func() { calls.Run(c.ctx) })
	// A router built without a database (the route walks) watches nothing.
	if d.DB != nil {
		c.talkNotices = talknotice.NewWatcher(&talknotice.Watcher{
			DB: d.DB, ActiveMembers: c.hub.ActiveVoiceMembers, VoiceMembers: c.hub.VoiceMembers,
		})
	}
	c.hub.Presence = func(user, channel uuid.UUID, joined, resumed bool) {
		if audited != nil {
			audited(user, channel, joined, resumed)
		}
		m.OnPresence(user, channel, joined)
		calls.OnPresence(user, channel, joined)
		if c.talkNotices != nil {
			c.talkNotices.OnPresence(user, channel, joined, resumed)
		}
	}
	c.chatH.Calls = calls
	c.chatH.Talks = m
	c.chatH.TalkLimit = httpx.NewRateLimiter(talks.TalkRequestsPerMinute, time.Minute).Named("talk")
}

// wireTalkNotices attaches the push sender (when Web Push is enabled) and
// starts the Talk notice watcher and sender goroutines.
func (c *components) wireTalkNotices(pusher talknotice.Pusher) {
	if c.talkNotices == nil {
		return
	}
	if pusher != nil {
		sender := talknotice.NewSender(&talknotice.Sender{
			DB: c.d.DB, Perms: c.permSvc, Push: pusher,
			VoiceMembers: c.hub.VoiceMembers,
			InAnyTalk:    func(u uuid.UUID) bool { return len(c.hub.VoiceChannels(u)) > 0 },
		})
		c.talkNotices.OnWaiting = sender.Enqueue
		safego.Go("talk_notice_sender", safego.Crash, func() { sender.Run(c.ctx) })
	}
	safego.Go("talk_notice_watcher", safego.Crash, func() { c.talkNotices.Run(c.ctx) })
}
