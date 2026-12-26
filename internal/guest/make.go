package guest

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/audit"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/raid"
)

// MakeRequest is the body of POST /api/guest-links.
type MakeRequest struct {
	// ChannelID is the Talk, the text channel or the forum to share.
	ChannelID uuid.UUID `json:"channel_id" format:"uuid"`
	// PostID is the one post of the forum to share; required for a forum and
	// refused for everything else.
	PostID *uuid.UUID `json:"post_id" binding:"optional" format:"uuid" extensions:"x-nullable"`
	// Hours is how long the link lets people in: 1, 4 or 24; omitted: 4.
	Hours *int `json:"hours" binding:"optional" enums:"1,4,24"`
	// MaxGuests is how many guests may be there at once; omitted: 10.
	MaxGuests *int `json:"max_guests" binding:"optional" minimum:"1" maximum:"10" extensions:"x-nullable"`
	// Ask: somebody has to let each guest in. Always so for a hidden channel.
	Ask bool `json:"ask" binding:"optional"`
}

// wish is a request with its defaults filled in.
type wish struct {
	channel, post uuid.UUID
	hours, guests int
	ask           bool
}

func (r MakeRequest) resolve() (wish, error) {
	w := wish{channel: r.ChannelID, hours: defaultHours, guests: defaultGuests, ask: r.Ask}
	if r.PostID != nil {
		w.post = *r.PostID
	}
	if r.Hours != nil {
		w.hours = *r.Hours
	}
	if r.MaxGuests != nil {
		w.guests = *r.MaxGuests
	}
	switch {
	case w.channel == uuid.Nil:
		return wish{}, httpx.ErrInvalidInput("channel_id is required")
	case !slices.Contains(lifetimes, w.hours):
		return wish{}, httpx.ErrInvalidInput("hours must be 1, 4 or 24")
	case w.guests < 1 || w.guests > maxGuests:
		return wish{}, httpx.ErrInvalidInput(fmt.Sprintf("max_guests must be between 1 and %d", maxGuests))
	}
	return w, nil
}

var (
	errPostNotFound = httpx.ErrNotFound("post not found")
	errNoAccount    = httpx.ErrForbidden("this account cannot make guest links")
)

// makeLink stores a new link of the member's. What cannot succeed is refused
// before the transaction, which holds the settings row and with it every
// sign-up; inside it everything is asked again.
func (a *API) makeLink(ctx context.Context, sub perm.Subject, req MakeRequest) (*Link, error) {
	w, err := req.resolve()
	if err != nil {
		return nil, err
	}
	snap, err := a.Perms.ForChannel(ctx, w.channel)
	if err != nil {
		return nil, err
	}
	if _, err := admit(ctx, a.DB, snap, sub, w); err != nil {
		return nil, err
	}
	if err := raid.CheckGuestEntry(ctx, a.DB); err != nil {
		return nil, err
	}
	var out *Link
	err = pgx.BeginFunc(ctx, a.DB, func(tx pgx.Tx) error {
		out, err = a.makeLinkTx(ctx, tx, sub, w)
		return err
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (a *API) makeLinkTx(ctx context.Context, tx pgx.Tx, sub perm.Subject, w wish) (*Link, error) {
	if err := lockPlace(ctx, tx, sub.ID, w); err != nil {
		return nil, err
	}
	if err := raid.LockGuestEntry(ctx, tx); err != nil {
		return nil, err
	}
	snap, err := a.Perms.SnapshotTx(ctx, tx)
	if err != nil {
		return nil, err
	}
	link, err := admit(ctx, tx, snap, sub, w)
	if err != nil {
		return nil, err
	}
	out, err := insertLink(ctx, tx, link, w)
	if err != nil {
		return nil, err
	}
	return out, a.record(ctx, tx, "guest.link_create", out, map[string]any{"hours": w.hours, "max_guests": out.MaxGuests, "ask": out.Ask, "hidden": out.Hidden})
}

// lockPlace keeps the maker, the channel and the post from being deleted until
// the link is stored. It comes before the lock of the settings: deleting a
// channel holds the channel and then clears it from the settings, so the other
// order is a deadlock. The maker comes first because deleting an account holds
// the account and then its posts.
func lockPlace(ctx context.Context, tx pgx.Tx, maker uuid.UUID, w wish) error {
	if err := lockRow(ctx, tx, errNoAccount, `SELECT 1 FROM users WHERE id = $1 AND NOT is_guest FOR KEY SHARE`, maker); err != nil {
		return err
	}
	if err := lockRow(ctx, tx, perm.ErrChannelHidden, `SELECT 1 FROM channels WHERE id = $1 FOR KEY SHARE`, w.channel); err != nil {
		return err
	}
	if w.post == uuid.Nil {
		return nil
	}
	return lockRow(ctx, tx, errPostNotFound, `SELECT 1 FROM messages WHERE id = $1 FOR KEY SHARE`, w.post)
}

func lockRow(ctx context.Context, tx pgx.Tx, gone error, sql string, id uuid.UUID) error {
	var one int
	err := tx.QueryRow(ctx, sql, id).Scan(&one)
	if errors.Is(err, pgx.ErrNoRows) {
		return gone
	}
	if err != nil {
		return fmt.Errorf("lock for a guest: %w", err)
	}
	return nil
}

// admit decides whether the member may have this link now, and returns it.
func admit(ctx context.Context, q db.Querier, snap *perm.Snapshot, sub perm.Subject, w wish) (perm.GuestLink, error) {
	link := snap.NewGuestLink(sub, w.channel, w.post)
	if err := snap.ShareRefusal(sub, link); err != nil {
		return link, err
	}
	if wait := snap.GuestWait(link.Kind); wait >= maxVisit {
		return link, httpx.ErrConflict("new members wait so long here that a guest could never take part")
	}
	if err := checkPost(ctx, q, link); err != nil {
		return link, err
	}
	return link, checkCaps(ctx, q, sub.ID, liveLimit(snap, sub))
}

// managesInvites reports whether the member holds Manage invites server-wide.
func managesInvites(snap *perm.Snapshot, sub perm.Subject) bool {
	return snap.Global(sub).HasAny(perm.Administrator | perm.CreateInvites)
}

// liveLimit is how many links of the member may be open at once.
func liveLimit(snap *perm.Snapshot, sub perm.Subject) int {
	if managesInvites(snap, sub) {
		return maxLiveManager
	}
	return maxLive
}

// checkPost wants a post of this forum for a forum, and none elsewhere.
func checkPost(ctx context.Context, q db.Querier, link perm.GuestLink) error {
	if link.Kind != perm.GuestPost {
		if link.Post != uuid.Nil {
			return httpx.ErrInvalidInput("post_id is only for forums")
		}
		return nil
	}
	if link.Post == uuid.Nil {
		return httpx.ErrInvalidInput("post_id is required: only one post of a forum can be shared")
	}
	var there bool
	err := q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM messages WHERE id = $1 AND channel_id = $2 AND parent_id IS NULL
		AND (expires_at IS NULL OR expires_at > NOW()))`, link.Post, link.Channel).Scan(&there)
	if err != nil {
		return fmt.Errorf("look up the shared post: %w", err)
	}
	if !there {
		return errPostNotFound
	}
	return nil
}

// checkCaps refuses a member who was blocked meanwhile, has too many open links
// or made too many. The links of the last hour are counted in the audit log:
// a link goes with its channel, and a Talk of one's own is quickly made and
// gone.
func checkCaps(ctx context.Context, q db.Querier, maker uuid.UUID, limit int) error {
	var active bool
	var live, lastHour int
	err := q.QueryRow(ctx, `SELECT NOT `+auth.InactiveSQL("u")+`,
			(SELECT COUNT(*) FROM guest_links WHERE created_by = u.id AND closed_at IS NULL AND expires_at > NOW()),
			(SELECT COUNT(*) FROM audit_log WHERE actor_id = u.id AND action = 'guest.link_create' AND created_at > NOW() - INTERVAL '1 hour')
		FROM users u WHERE u.id = $1 AND NOT u.is_guest`, maker).Scan(&active, &live, &lastHour)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("count guest links: %w", err)
	}
	switch {
	case !active:
		return errNoAccount
	case live >= limit:
		return httpx.ErrConflict(fmt.Sprintf("you already have %d open guest links: close one first", limit))
	case lastHour >= maxPerHour:
		e := httpx.NewAPIError(http.StatusTooManyRequests, httpx.CodeRateLimited, fmt.Sprintf("you can make %d guest links per hour", maxPerHour))
		e.RetryAfter = time.Hour
		return e
	}
	return nil
}

// codeTries is how often a code that is taken is drawn again.
const codeTries = 5

// insertLink stores the link under a fresh code. The database computes the
// times, and a code that is taken is no error, because the database would name
// the code in it.
func insertLink(ctx context.Context, tx pgx.Tx, link perm.GuestLink, w wish) (*Link, error) {
	out := &Link{Scope: link.Kind, ChannelID: link.Channel, CreatedBy: link.Creator, MaxGuests: w.guests,
		Ask: w.ask || link.Hidden, Hidden: link.Hidden, Works: true}
	if link.Post != uuid.Nil {
		out.PostID = &link.Post
	}
	for range codeTries {
		code, err := newCode()
		if err != nil {
			return nil, err
		}
		err = tx.QueryRow(ctx, `
			INSERT INTO guest_links (code, scope, channel_id, post_id, created_by, max_guests, ask, hidden, expires_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW() + make_interval(hours => $9))
			ON CONFLICT (code) DO NOTHING RETURNING id, created_at, expires_at`,
			code, string(out.Scope), out.ChannelID, out.PostID, out.CreatedBy, out.MaxGuests, out.Ask, out.Hidden, w.hours).
			Scan(&out.ID, &out.CreatedAt, &out.ExpiresAt)
		if err == nil {
			out.Code = code
			return out, nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("store guest link: %w", err)
		}
	}
	return nil, errors.New("store guest link: no free code found")
}

// record writes the audit entry in the transaction of the change. Who may see
// the channel may read it; the code is never in it.
func (a *API) record(ctx context.Context, tx pgx.Tx, action string, l *Link, details map[string]any) error {
	details["scope"] = string(l.Scope)
	if l.PostID != nil {
		details["post_id"] = l.PostID.String()
	}
	ch := l.ChannelID
	return a.Audit.RecordTx(ctx, tx, audit.Entry{Action: action, TargetType: "guest_link", TargetID: l.ID.String(), ChannelID: &ch, Details: details})
}
