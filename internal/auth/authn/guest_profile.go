package authn

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// errNoSuchGuest is the answer for an account that does not exist (auth.GetUser).
var errNoSuchGuest = httpx.ErrNotFound("user not found")

// checkGuestProfile lets viewer read the profile of somebody who is a guest
// only while the viewer may see the place the guest came to, also after the
// visit, since their messages are still there, and says who invited them. Anybody else gets the 404 of an
// account that does not exist: a guest in a hidden Talk is part of what is
// hidden. About members it says nothing.
func (h *Handler) checkGuestProfile(ctx context.Context, viewer perm.Subject, id uuid.UUID) (guest bool, invite *auth.GuestInvite, err error) {
	snap, err := h.Perms.Snapshot(ctx)
	if err != nil {
		return false, nil, err
	}
	if !snap.IsGuest(id) {
		return false, nil, nil
	}
	var place uuid.UUID
	var gone bool
	invite = &auth.GuestInvite{By: &auth.TakenInBy{}}
	err = h.Sessions.DB.QueryRow(ctx, `SELECT l.channel_id, g.entered_at, m.id, m.display_name, m.deleted_at IS NOT NULL
		FROM guests g JOIN guest_links l ON l.id = g.link_id JOIN users m ON m.id = l.created_by AND NOT m.is_guest
		WHERE g.user_id = $1`, id).Scan(&place, &invite.At, &invite.By.ID, &invite.By.DisplayName, &gone)
	if errors.Is(err, pgx.ErrNoRows) {
		return true, nil, errNoSuchGuest
	}
	if err != nil {
		return true, nil, fmt.Errorf("load a guest's place: %w", err)
	}
	if gone {
		invite.By = nil
	}
	p, err := h.Perms.Channel(ctx, viewer, place)
	if err != nil {
		return true, nil, err
	}
	if !p.Has(perm.ViewChannel) {
		return true, nil, errNoSuchGuest
	}
	return true, invite, nil
}

// guestCard is what a guest's profile shows: who they are and since when.
func guestCard(u *auth.User) auth.User {
	return auth.User{ID: u.ID, Username: u.Username, DisplayName: u.DisplayName, Role: u.Role, AvatarURL: u.AvatarURL, CreatedAt: u.CreatedAt, IsGuest: u.IsGuest}
}
