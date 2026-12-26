package guestchat

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/chat/messages"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/emoji"
	"github.com/mnema-xyz/talk/v4/internal/guest"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/media"
	"github.com/mnema-xyz/talk/v4/internal/mention"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

const (
	// messagesPerMinute is how many messages one guest may write or change,
	// linkMessagesPerMinute all guests of one link together.
	messagesPerMinute     = 20
	linkMessagesPerMinute = 60
	defaultPage           = 50
	maxPage               = 100
)

// API serves the messages of a visit. The guests' door has checked the guest
// before each request (guest.From).
type API struct {
	DB       *db.Pool
	Perms    *perm.Service
	Door     *guest.API
	Rooms    guest.Rooms
	Messages *messages.API
	Media    *media.Handler
	Emoji    *emoji.Handler
	Live     Live

	perGuest, perLink *httpx.RateLimiter
	feed              chan published
}

// New returns a ready to mount.
func New(a API) *API {
	perm.Must(a.Perms, "guest chat")
	a.perGuest = httpx.NewRateLimiter(messagesPerMinute, time.Minute).Named("guest_message")
	a.perLink = httpx.NewRateLimiter(linkMessagesPerMinute, time.Minute).Named("guest_link_message")
	a.feed = make(chan published, feedQueue)
	return &a
}

// seenSQL is perm.GuestVisit.Sees in SQL for the messages row m; its two
// arguments are $1 and $2. A message whose lifetime ended is seen by nobody.
func seenSQL(v perm.GuestVisit) (string, []any) {
	cond, arg := `m.channel_id = $1 AND m.parent_id IS NULL AND m.created_at > $2`, any(v.Since)
	if v.Link.Kind == perm.GuestPost {
		cond, arg = `m.channel_id = $1 AND (m.id = $2 OR m.parent_id = $2)`, v.Link.Post
	}
	return `(` + cond + ` AND ` + core.LiveSQL("m") + `)`, []any{v.Link.Channel, arg}
}

// stillHere is the guest's step in the transaction of a change or a reaction:
// the visit runs, and the post is not locked. Writing asks for the lock itself.
func (a *API) stillHere(ctx context.Context, v *guest.Visitor) func(pgx.Tx) error {
	return func(tx pgx.Tx) error {
		if err := guest.StillHere(ctx, tx, v.ID); err != nil || v.Visit.Link.Kind != perm.GuestPost {
			return err
		}
		var locked bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM messages WHERE id = $1 AND is_locked)`, v.Visit.Link.Post).Scan(&locked); err != nil {
			return fmt.Errorf("check the lock of a post: %w", err)
		}
		if locked {
			return httpx.ErrForbidden("this post is locked")
		}
		return nil
	}
}

// find loads one message, if the guest sees it.
func (a *API) find(ctx context.Context, v *guest.Visitor, id uuid.UUID) (*core.Message, error) {
	seen, args := seenSQL(v.Visit)
	msgs, err := messages.QueryMessages(ctx, a.DB, messages.MessageSelect+` WHERE m.id = $3 AND `+seen, append(args, id)...)
	if err != nil {
		return nil, err
	}
	if len(msgs) == 0 || !v.Visit.Sees(seenMessage(&msgs[0])) {
		return nil, core.ErrMessageNotFound
	}
	return &msgs[0], nil
}

// list loads a page, the oldest message first: the newest, or those before the
// message before.
func (a *API) list(ctx context.Context, v *guest.Visitor, before *uuid.UUID, limit int) ([]core.Message, error) {
	if before != nil {
		if _, err := a.find(ctx, v, *before); err != nil {
			return nil, err
		}
	}
	seen, args := seenSQL(v.Visit)
	msgs, err := messages.QueryMessages(ctx, a.DB, messages.MessageSelect+` WHERE `+seen+`
			AND ($3::uuid IS NULL OR (m.created_at, m.id) < (SELECT b.created_at, b.id FROM messages b WHERE b.id = $3))
		ORDER BY m.created_at DESC, m.id DESC LIMIT $4`, append(args, before, limit)...)
	slices.Reverse(msgs)
	return msgs, err
}

// Show turns messages into what the guest gets of them. Those the guest does
// not see are left out, whoever loaded them.
func (a *API) Show(ctx context.Context, v *guest.Visitor, msgs []core.Message) ([]Message, error) {
	msgs = slices.DeleteFunc(slices.Clone(msgs), func(m core.Message) bool { return !v.Visit.Sees(seenMessage(&m)) })
	out := make([]Message, 0, len(msgs))
	if len(msgs) == 0 {
		return out, nil
	}
	p, err := a.page(ctx, v, msgs)
	if err != nil {
		return nil, err
	}
	for i := range msgs {
		out = append(out, p.message(&msgs[i]))
	}
	return out, nil
}

func (a *API) page(ctx context.Context, v *guest.Visitor, msgs []core.Message) (*page, error) {
	snap, err := a.Perms.Snapshot(ctx)
	if err != nil {
		return nil, err
	}
	p := &page{guest: v.ID, quotes: map[uuid.UUID]string{}, names: names{seen: map[string]string{}, roles: roleNames(snap.Roles())}}
	var quoted []uuid.UUID
	var named []string
	for _, m := range msgs {
		named = append(named, namesIn(m.UserID, m.Content)...)
		if q := m.ReplyTo; q != nil && !q.Deleted {
			quoted = append(quoted, q.ID)
		}
	}
	inQuotes, err := a.readQuotes(ctx, v, p, quoted)
	if err != nil {
		return nil, err
	}
	return p, a.readPeople(ctx, v, p, append(named, inQuotes...))
}

// namesIn are the names to look up in a text: none of a guest's. Whatever the
// server did with one, an error or only the time it takes would tell which
// names have an account.
func namesIn(author uuid.UUID, text string) []string {
	if perm.WasGuest(author) {
		return nil
	}
	return mention.Names(text)
}

// readQuotes reads the whole texts of the answered messages the guest sees, and
// returns the names in them. The start of a long one that members get is
// escaped ("@bob\_b"), and a name in it is no longer found.
func (a *API) readQuotes(ctx context.Context, v *guest.Visitor, p *page, quoted []uuid.UUID) (named []string, err error) {
	if len(quoted) == 0 {
		return nil, nil
	}
	seen, args := seenSQL(v.Visit)
	rows, _ := a.DB.Query(ctx, `SELECT m.id, m.user_id, m.content FROM messages m WHERE m.id = ANY($3) AND `+seen, append(args, quoted)...)
	var id, author uuid.UUID
	var text string
	_, err = pgx.ForEachRow(rows, []any{&id, &author, &text}, func() error {
		p.quotes[id] = text
		named = append(named, namesIn(author, text)...)
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("look up quotes: %w", err)
	}
	return named, nil
}

// readPeople reads the shown names of the named people the guest sees.
func (a *API) readPeople(ctx context.Context, v *guest.Visitor, p *page, named []string) error {
	if len(named) == 0 {
		return nil
	}
	seen, args := seenSQL(v.Visit)
	rows, _ := a.DB.Query(ctx, `
		SELECT lower(u.username), u.display_name FROM users u WHERE NOT u.is_guest AND lower(u.username) = ANY($3)
			AND (u.id = ANY($4) OR EXISTS (SELECT 1 FROM messages m WHERE m.user_id = u.id AND `+seen+`))`, append(args, named, a.inTalk(v))...)
	var username, shown string
	_, err := pgx.ForEachRow(rows, []any{&username, &shown}, func() error {
		p.names.seen[username] = shown
		return nil
	})
	if err != nil {
		return fmt.Errorf("look up people: %w", err)
	}
	return nil
}

// fromSeat has a guest of a Talk see what was written since they took the seat
// they have, also one that is held after a drop. It is false without a seat.
// Nobody reads unseen, and nobody waits outside to read it later. At the other
// places the time of coming in stays.
func (a *API) fromSeat(v *guest.Visitor) bool {
	if v.Visit.Link.Kind != perm.GuestTalk {
		return true
	}
	if a.Rooms == nil {
		return false
	}
	since, ok := a.Rooms.GuestSeat(v.Visit.Link.Channel, v.ID)
	if since.After(v.Visit.Since) {
		v.Visit.Since = since
	}
	return ok
}

// inTalk lists who is in the guest's Talk now.
func (a *API) inTalk(v *guest.Visitor) []uuid.UUID {
	if v.Visit.Link.Kind != perm.GuestTalk || a.Rooms == nil {
		return nil
	}
	return a.Rooms.VoiceMembers(v.Visit.Link.Channel)
}

// maySee decides about a file: one of a message the guest sees, or the picture
// of a person they see.
func (a *API) maySee(v *guest.Visitor) func(context.Context, media.GuestFile) (bool, error) {
	return func(ctx context.Context, f media.GuestFile) (bool, error) {
		if f.Message != nil {
			_, err := a.find(ctx, v, *f.Message)
			if errors.Is(err, core.ErrMessageNotFound) {
				return false, nil
			}
			return err == nil, err
		}
		seen, args := seenSQL(v.Visit)
		var ok bool
		err := a.DB.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM users u WHERE u.avatar_s3_key = $3 AND NOT u.is_guest
			AND (u.id = ANY($4) OR EXISTS (SELECT 1 FROM messages m WHERE m.user_id = u.id AND `+seen+`)))`,
			append(args, f.ID.String(), a.inTalk(v))...).Scan(&ok)
		return ok, err
	}
}
