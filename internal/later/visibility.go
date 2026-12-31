package later

import (
	"context"
	"fmt"
	"net/http"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/mdplain"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// MessageRef is what a reminder shows of its message. It is only sent while the
// owner may still see the message (the check runs on every read).
type MessageRef struct {
	ID        uuid.UUID  `json:"id" format:"uuid"`
	ChannelID uuid.UUID  `json:"channel_id" format:"uuid"`
	ParentID  *uuid.UUID `json:"parent_id" format:"uuid" extensions:"x-nullable"`
	// ChannelName is empty for a direct message conversation.
	ChannelName string `json:"channel_name"`
	DM          bool   `json:"dm"`
	Author      string `json:"author"`
	// AuthorIsGuest marks an author who came in through a guest link.
	AuthorIsGuest bool `json:"author_is_guest,omitempty" binding:"optional"`
	// AuthorID lets the client fold a member the reader blocked.
	AuthorID uuid.UUID `json:"author_id,omitempty" binding:"optional" format:"uuid"`
	// Snippet is the start of the message text (the whole
	// text when it has at most 200 characters, else the first 200 characters
	// of its plain text as Markdown, each spoiler as ||…||).
	// Escaped plain text holds no links or formatting, and the escaping
	// (a backslash before symbols) makes it at most 996 characters long.
	Snippet string `json:"snippet"`
	// HasVoice says the message carries a voice message; absent otherwise.
	HasVoice bool `json:"has_voice,omitempty" binding:"optional"`
}

// loadRef reads a message with what a reminder shows of it. It returns nil
// when the message does not exist.
func (s *Service) loadRef(ctx context.Context, id uuid.UUID) (*MessageRef, error) {
	refs, err := s.loadRefs(ctx, []uuid.UUID{id})
	return refs[id], err
}

// loadRefs is loadRef for several messages in one query; a message that does
// not exist is missing from the result.
func (s *Service) loadRefs(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]*MessageRef, error) {
	rows, err := s.DB.Query(ctx, `
		SELECT m.id, m.channel_id, m.parent_id, c.name, m.in_dm, m.user_id, COALESCE(m.author_name, u.display_name), u.is_guest, m.content,
		       EXISTS (SELECT 1 FROM media md WHERE md.message_id = m.id AND md.voice_ms IS NOT NULL)
		FROM messages m JOIN channels c ON c.id = m.channel_id JOIN users u ON u.id = m.user_id
		WHERE m.id = ANY($1) AND `+core.LiveSQL("m"), ids)
	if err != nil {
		return nil, fmt.Errorf("load message: %w", err)
	}
	refs, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (*MessageRef, error) {
		var m MessageRef
		var content string
		if err := row.Scan(&m.ID, &m.ChannelID, &m.ParentID, &m.ChannelName, &m.DM, &m.AuthorID, &m.Author, &m.AuthorIsGuest, &content, &m.HasVoice); err != nil {
			return nil, err
		}
		m.Snippet = mdplain.Snippet(content, mdplain.SnippetLen)
		if m.DM {
			m.ChannelName = ""
		}
		return &m, nil
	})
	if err != nil {
		return nil, fmt.Errorf("load message: %w", err)
	}
	out := make(map[uuid.UUID]*MessageRef, len(refs))
	for _, ref := range refs {
		out[ref.ID] = ref
	}
	return out, nil
}

// canView reports whether the member may see the channel right now. A
// conversation is visible to its members only (the snapshot knows that rule).
// It fails closed: an unreadable permission state answers an error.
func (s *Service) canView(ctx context.Context, sub perm.Subject, channel uuid.UUID) (bool, error) {
	snap, err := s.Perms.ForChannel(ctx, channel)
	if err != nil {
		return false, err
	}
	return snap.Channel(sub, channel).Has(perm.ViewChannel), nil
}

// subjectOf is who an account is for permission questions; ok is false when the
// account is gone, disabled or banned.
func (s *Service) subjectOf(ctx context.Context, user uuid.UUID) (sub perm.Subject, ok bool, err error) {
	u, ok, err := s.activeUser(ctx, user)
	if err != nil || !ok {
		return sub, false, err
	}
	return u.Subject(), true, nil
}

// activeUser loads an account that may act now; ok is false when the account is
// gone, disabled or banned. The Owner rule stays with auth.User.Subject.
func (s *Service) activeUser(ctx context.Context, user uuid.UUID) (*auth.User, bool, error) {
	u, err := auth.GetActiveUser(ctx, s.DB, user)
	if apiErr, isAPI := httpx.AsAPIError(err); isAPI && apiErr.Status == http.StatusNotFound {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, fmt.Errorf("load account: %w", err)
	}
	return u, true, nil
}

// isGuest reports whether the author came as a guest, which a push has to say.
func (s *Service) isGuest(ctx context.Context, author uuid.UUID) (bool, error) {
	snap, err := s.Perms.Snapshot(ctx)
	if err != nil {
		return false, err
	}
	return snap.IsGuest(author), nil
}

// visibleRef returns the message when sub may see it now, nil otherwise.
func (s *Service) visibleRef(ctx context.Context, sub perm.Subject, id uuid.UUID) (*MessageRef, error) {
	ref, err := s.loadRef(ctx, id)
	if err != nil {
		return nil, err
	}
	return s.visible(ctx, sub, ref)
}

// visible returns ref when sub may see its channel now; nil (a missing
// message) and a hidden message both answer nil.
func (s *Service) visible(ctx context.Context, sub perm.Subject, ref *MessageRef) (*MessageRef, error) {
	if ref == nil {
		return nil, nil
	}
	ok, err := s.canView(ctx, sub, ref.ChannelID)
	if err != nil || !ok {
		return nil, err
	}
	return ref, nil
}
