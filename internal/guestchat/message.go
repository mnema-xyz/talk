// Package guestchat is the chat as guests get it (internal/guest): the messages
// of their Talk, chat or forum post, in a form of their own. Which messages a
// guest sees is decided by perm.GuestVisit.Sees; what of them, by Message.
package guestchat

import (
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/mdplain"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// Message is a message as a guest gets it. It is a type of its own, filled
// field by field: what members' messages gain later stays out until somebody
// adds it here. It carries no sign-in name, no counts of answers a guest does
// not see, and nothing that names another place (embeds, tags, polls,
// buttons, pins, forwards).
type Message struct {
	ID        uuid.UUID  `json:"id" format:"uuid"`
	Author    Author     `json:"author"`
	Text      string     `json:"text"`
	CreatedAt time.Time  `json:"created_at" format:"date-time"`
	IsEdited  bool       `json:"is_edited"`
	Files     []File     `json:"files"`
	Reactions []Reaction `json:"reactions"`
	// Quote is the message this one answers, when the guest sees it.
	Quote *Quote `json:"quote,omitempty" binding:"optional"`
	// ForYou: it mentions the guest or answers them.
	ForYou bool `json:"for_you"`
}

// Author is whoever wrote a message.
type Author struct {
	ID   uuid.UUID `json:"id" format:"uuid"`
	Name string    `json:"name"`
	// AvatarURL is under /api/guest/media; omitted when there is none.
	AvatarURL string `json:"avatar_url,omitempty" binding:"optional"`
	IsGuest   bool   `json:"is_guest"`
	// IsBot: a bot or a webhook.
	IsBot bool `json:"is_bot"`
}

// File is an attachment.
type File struct {
	ID        uuid.UUID `json:"id" format:"uuid"`
	Name      string    `json:"name"`
	MimeType  string    `json:"mime_type"`
	SizeBytes int64     `json:"size_bytes"`
	URL       string    `json:"url"`
	Width     *int      `json:"width,omitempty" binding:"optional"`
	Height    *int      `json:"height,omitempty" binding:"optional"`
	// VoiceMS and VoicePeaks are a voice message's length and loudness, as
	// members get them (core.MediaAttachment): only while messages.voice is on.
	VoiceMS    *int   `json:"voice_ms,omitempty" binding:"optional"`
	VoicePeaks []byte `json:"voice_peaks,omitempty" binding:"optional" swaggertype:"string" format:"byte"`
}

// Reaction is an emoji and how many gave it.
type Reaction struct {
	Emoji string `json:"emoji"`
	Count int    `json:"count" minimum:"1"`
	Mine  bool   `json:"mine"`
}

// Quote is the start of an answered message.
type Quote struct {
	ID     uuid.UUID `json:"id" format:"uuid"`
	Author Author    `json:"author"`
	Text   string    `json:"text"`
}

func seenMessage(m *core.Message) perm.SeenMessage {
	return seenRef(m.ID, m.ChannelID, m.ParentID, m.CreatedAt)
}

func reactionsFor(guest uuid.UUID, all []core.ReactionSummary) []Reaction {
	out := make([]Reaction, 0, len(all))
	for _, r := range all {
		out = append(out, Reaction{Emoji: r.Emoji, Count: r.Count, Mine: slices.Contains(r.Users, guest)})
	}
	return out
}

func filesOf(all []core.MediaAttachment) []File {
	out := []File{}
	for _, f := range all {
		if !f.IsDeleted {
			out = append(out, File{ID: f.ID, Name: f.OriginalFilename, MimeType: f.MimeType, SizeBytes: f.SizeBytes,
				URL: "/api/guest/media/" + f.ID.String(), Width: f.Width, Height: f.Height,
				VoiceMS: f.VoiceMS, VoicePeaks: f.VoicePeaks})
		}
	}
	return out
}

// page is what the messages of one answer need besides themselves.
type page struct {
	guest  uuid.UUID
	quotes map[uuid.UUID]string // the whole texts of the quoted messages the guest sees
	names  names
}

func (p *page) message(m *core.Message) Message {
	out := Message{ID: m.ID, CreatedAt: m.CreatedAt, IsEdited: m.IsEdited, Files: filesOf(m.Attachments), Reactions: reactionsFor(p.guest, m.Reactions),
		Author: Author{ID: m.UserID, Name: m.DisplayName, AvatarURL: auth.GuestMediaURL(m.AvatarURL), IsGuest: m.IsGuest, IsBot: m.IsBot},
		Text:   p.text(m.IsGuest, m.Content), ForYou: slices.Contains(m.Mentions, p.guest)}
	q := m.ReplyTo
	if q == nil || q.Deleted {
		return out
	}
	out.ForYou = out.ForYou || (q.UserID == p.guest && m.UserID != p.guest)
	if text, ok := p.quotes[q.ID]; ok {
		out.Quote = &Quote{ID: q.ID, Text: mdplain.Snippet(p.text(q.IsGuest, text), mdplain.SnippetLen),
			Author: Author{ID: q.UserID, Name: q.DisplayName, AvatarURL: auth.GuestMediaURL(q.AvatarURL), IsGuest: q.IsGuest, IsBot: q.IsBot}}
	}
	return out
}

// text is what somebody wrote, without the names of people the guest does not
// see. What a guest wrote stays as typed: were names replaced there, a guest
// could write any name and read from the answer whether it has an account.
func (p *page) text(byGuest bool, content string) string {
	if byGuest {
		return content
	}
	return p.names.hide(content)
}
