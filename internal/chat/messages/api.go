package messages

import (
	"github.com/go-chi/chi/v5"
	"github.com/mnema-xyz/talk/v4/internal/audit"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/chat/mentions"
	"github.com/mnema-xyz/talk/v4/internal/chat/readstate"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
)

// API serves messages: history, posting, editing, deleting, reactions, threads
// and thread follows, pins, forwarding, edit history and bulk deletes. The chat
// Handler builds it from its own fields (so the server wiring is unchanged) and
// shares it with the bot API, which reuses these handlers.
type API struct {
	DB     *db.Pool
	Events events.Publisher
	// Posts posts messages (POST /channels/{channelID}/messages and the bot API).
	Posts *Service
	// Guard decides who may see and use which channel.
	Guard core.Guard
	// Objects deletes the media of removed messages; nil skips it.
	Objects core.ObjectDeleter
	// Online resolves @here; nil means nobody is online.
	Online mentions.OnlineSource
	// Audit records message deletions and edits; nil records nothing.
	Audit *audit.Log
	// Recount tells members their counts of a channel again after a delete or
	// an edit there (it queues; see readstate.Recounter); nil tells nobody.
	Recount *readstate.Recounter
	// Views remembers recent edit-history reads (see edit_history.go); it lives
	// in the Handler so every API built from it shares one memory.
	Views *HistoryViews
	// EditHistoryLimit caps edit-history reads per member; nil means no cap.
	EditHistoryLimit *httpx.RateLimiter
	// PinLimit caps pinning and unpinning per member (each change is broadcast); nil means no cap.
	PinLimit *httpx.RateLimiter
	// FollowLimit caps thread follow changes per member; nil means no cap.
	FollowLimit *httpx.RateLimiter
	// ForwardLimit caps forwarding per member; nil means no cap.
	ForwardLimit *httpx.RateLimiter
	// PostLimit caps posting messages per member; nil means no cap.
	PostLimit *httpx.RateLimiter
	// EditLimit caps message edits per member (each writes a version and an audit entry); nil means no cap.
	EditLimit *httpx.RateLimiter
	// ReactionLimit caps reaction toggles per member (each is broadcast); nil means no cap.
	ReactionLimit *httpx.RateLimiter
}

// EditsPerMinute is how many message and forum post edits one member may make
// per minute: every edit keeps the replaced version and an audit entry with
// the text before and after, so the general write budget is far too generous.
const EditsPerMinute = 30

// ReactionsPerMinute is how many reaction toggles one member may make per
// minute; every toggle is broadcast to the channel (and to webhooks and bots).
const ReactionsPerMinute = 60

// LimitEdits returns r with the edit budget applied (EditLimit), for the
// routes that edit a message's text for a member.
func (a *API) LimitEdits(r chi.Router) chi.Router {
	if a.EditLimit == nil {
		return r
	}
	return r.With(a.EditLimit.By(auth.UserKey))
}

// PostsPerMinute is how many messages one member may post per minute through
// POST /channels/{channelID}/messages and POST /channels/{channelID}/posts
// (forum posts) together: far above anyone typing, low enough
// that one account cannot flood a channel (and every reader's socket) at the
// general write budget.
const PostsPerMinute = 120

// LimitPosts returns r with the posting budget applied (PostLimit), for every
// route that posts a new message for a member: the channel message route and
// a forum's new post share one budget.
func (a *API) LimitPosts(r chi.Router) chi.Router {
	if a.PostLimit == nil {
		return r
	}
	return r.With(a.PostLimit.By(auth.UserKey))
}

// Mount registers the message routes (RequireUser must already apply).
func (a *API) Mount(r chi.Router) {
	r.Get("/channels/{channelID}/messages", httpx.Handle(a.ListMessages))
	a.LimitPosts(r).Post("/channels/{channelID}/messages", httpx.Handle(a.ServeCreateMessage))
	a.LimitEdits(r).Put("/channels/{channelID}/messages/{messageID}", httpx.Handle(a.ServeEditMessage))
	r.Delete("/channels/{channelID}/messages/{messageID}", httpx.Handle(a.DeleteMessage))
	a.mountModeration(r)
	a.mountForward(r)
	history := r
	if a.EditHistoryLimit != nil {
		history = r.With(a.EditHistoryLimit.By(auth.UserKey))
	}
	history.Get("/channels/{channelID}/messages/{messageID}/edits", httpx.Handle(a.getEditHistory))
	reactions := r
	if a.ReactionLimit != nil {
		reactions = r.With(a.ReactionLimit.By(auth.UserKey))
	}
	reactions.Post("/messages/{messageID}/reactions", httpx.Handle(a.ToggleReaction))
	r.Get("/messages/{messageID}/thread", httpx.Handle(a.GetThread))
	follow := r
	if a.FollowLimit != nil {
		follow = r.With(a.FollowLimit.By(auth.UserKey))
	}
	follow.Put("/threads/{threadID}/follow", httpx.Handle(a.putThreadFollow))
	follow.Delete("/threads/{threadID}/follow", httpx.Handle(a.deleteThreadFollow))
	r.Get("/threads/following", httpx.Handle(a.ListFollowedThreads))
	r.Get("/messages/by-number/{number}", httpx.Handle(a.ServeGetMessageByNumber))
}
