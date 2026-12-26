package guest

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// Link is a guest link as its maker and the admins see it.
type Link struct {
	ID uuid.UUID `json:"id" format:"uuid"`
	// Code is the end of the address (/j/{code}). Only the member who made
	// the link gets it.
	Code string `json:"code,omitempty" binding:"optional"`
	// Scope says what guests see: a Talk and its chat, a chat, or one forum post.
	Scope     perm.GuestKind `json:"scope" swaggertype:"string" enums:"talk,chat,post"`
	ChannelID uuid.UUID      `json:"channel_id" format:"uuid"`
	// PostID is the forum post; only with the scope "post".
	PostID    *uuid.UUID `json:"post_id,omitempty" binding:"optional" format:"uuid"`
	CreatedBy uuid.UUID  `json:"created_by" format:"uuid"`
	// MaxGuests is how many guests may be there at once.
	MaxGuests int `json:"max_guests" minimum:"1" maximum:"10"`
	// Guests is how many visits through this link are running.
	Guests int `json:"guests" minimum:"0"`
	// Ask: somebody has to let each guest in.
	Ask bool `json:"ask"`
	// Hidden: made for a channel that not every member sees.
	Hidden    bool      `json:"hidden"`
	CreatedAt time.Time `json:"created_at" format:"date-time"`
	// ExpiresAt is when nobody can come in any more; who is there stays.
	ExpiresAt time.Time `json:"expires_at" format:"date-time"`
	// Works is false while the maker could not make this link again, for
	// example because they lost the right or the channel was hidden: nobody
	// gets in, and its guests see nothing.
	Works bool `json:"works"`
}

func (l *Link) forPerm() perm.GuestLink {
	out := perm.GuestLink{ID: l.ID, Kind: l.Scope, Channel: l.ChannelID, Hidden: l.Hidden, Creator: l.CreatedBy}
	if l.PostID != nil {
		out.Post = *l.PostID
	}
	return out
}

// openLinks returns the links that are not closed and either still let
// somebody in or have guests inside, newest first: those of one maker with
// their codes, or everybody's (maker nil) without.
func openLinks(ctx context.Context, q db.Querier, snap *perm.Snapshot, maker *uuid.UUID) ([]Link, error) {
	// An error of the query comes out of CollectRows.
	rows, _ := q.Query(ctx, `
		SELECT l.id, CASE WHEN l.created_by = $1 THEN l.code ELSE '' END, l.scope, l.channel_id, l.post_id, l.created_by,
			l.max_guests, g.n, l.ask, l.hidden, l.created_at, l.expires_at, FALSE
		FROM guest_links l
		CROSS JOIN LATERAL (SELECT COUNT(*)::int AS n FROM guests WHERE link_id = l.id AND ended_at IS NULL) g
		WHERE l.closed_at IS NULL AND (l.expires_at > NOW() OR g.n > 0) AND ($1::uuid IS NULL OR l.created_by = $1)
		ORDER BY l.created_at DESC, l.id`, maker)
	links, err := pgx.CollectRows(rows, pgx.RowToStructByPos[Link])
	if err != nil {
		return nil, fmt.Errorf("list guest links: %w", err)
	}
	for i := range links {
		l := &links[i]
		l.Works = snap.MayShare(perm.Subject{ID: l.CreatedBy}, l.forPerm())
	}
	return links, nil
}
