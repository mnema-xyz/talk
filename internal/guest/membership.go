package guest

import (
	"context"
	"errors"
	"fmt"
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

// Becoming a member. The guest asks, which gives nothing; a member who may
// invite allows it with their name; the guest signs up (signup.go). Until then
// it can be taken back.
//
// Locks, in this order: the settings, the member who allows, the guest's
// account, the visit. The member comes before the visit because the erasure of
// their account holds it and then clears guests.signup_by.

var (
	errAskedAlready = httpx.ErrConflict("you have asked already")
	errNotAsked     = httpx.ErrConflict("this guest has not asked to become a member")
	errAllowed      = httpx.ErrConflict("somebody else allows this guest to become a member already")
)

// Membership is what a member has to know before they take a guest in.
type Membership struct {
	ID   uuid.UUID `json:"id" format:"uuid"`
	Name string    `json:"name"`
	// CameAt and LinkOwnerName say which guest of this name it is.
	CameAt        time.Time `json:"came_at" format:"date-time"`
	LinkOwnerID   uuid.UUID `json:"link_owner_id" format:"uuid"`
	LinkOwnerName string    `json:"link_owner_name"`
	// LinkID is the link the guest came in through, for "close this link";
	// closing is checked on its own.
	LinkID    uuid.UUID  `json:"link_id" format:"uuid"`
	ChannelID uuid.UUID  `json:"channel_id" format:"uuid"`
	PostID    *uuid.UUID `json:"post_id,omitempty" binding:"optional" format:"uuid"`
	Place     Place      `json:"place"`
	// SameName: a member is already called that, as a reader sees it.
	SameName bool `json:"same_name"`
	// AskedAt is when the guest asked to become a member; missing: not yet, and
	// then nobody can allow it.
	AskedAt *time.Time `json:"asked_at,omitempty" binding:"optional" format:"date-time"`
	// Sees are the channels every new member sees, as far as the asking member
	// sees them, and Permissions what every new member may do server-wide.
	Sees        []Channel `json:"sees"`
	Permissions perm.Set  `json:"permissions" swaggertype:"integer" minimum:"0"`
	// WriteWaitMinutes and SpeakWaitMinutes are how long a new member waits.
	WriteWaitMinutes int `json:"write_wait_minutes" minimum:"0"`
	SpeakWaitMinutes int `json:"speak_wait_minutes" minimum:"0"`
	// AllowedByID and AllowedByName are who allows it; missing: nobody yet, or
	// they may not any more.
	AllowedByID   *uuid.UUID `json:"allowed_by_id,omitempty" binding:"optional" format:"uuid"`
	AllowedByName string     `json:"allowed_by_name,omitempty" binding:"optional"`
	// CanTakeBack: the asking member may take the permission back.
	CanTakeBack bool `json:"can_take_back"`
}

// Channel is a channel by its name.
type Channel struct {
	ID   uuid.UUID `json:"id" format:"uuid"`
	Name string    `json:"name"`
	Type string    `json:"type"`
}

// mayTakeIn says why sub may not take a guest of link in, nil when they may:
// they view the place and may invite to the whole server. Without a view of the
// place there is no such guest.
func mayTakeIn(snap *perm.Snapshot, sub perm.Subject, link perm.GuestLink) error {
	if !snap.Channel(sub, link.Channel).Has(perm.ViewChannel) {
		return errGuestNotFound
	}
	global := snap.Global(sub)
	if global.HasAny(perm.Administrator | perm.CreateInvites) {
		return nil
	}
	return snap.Deny(sub, global, perm.CreateMemberInvites)
}

// askMembership notes that a guest would like to become a member, once per visit.
func (a *API) askMembership(ctx context.Context, id uuid.UUID) error {
	tag, err := a.DB.Exec(ctx, `UPDATE guests SET signup_asked_at = NOW() WHERE user_id = $1 AND ended_at IS NULL AND signup_asked_at IS NULL`, id)
	if err != nil {
		return fmt.Errorf("ask for a membership: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return errAskedAlready
	}
	return nil
}

// membership fills the window in which sub decides about a guest.
func (a *API) membership(ctx context.Context, sub perm.Subject, id uuid.UUID) (*Membership, error) {
	snap, err := a.Perms.Snapshot(ctx)
	if err != nil {
		return nil, err
	}
	visit, _, ok := snap.Guest(id)
	if !ok {
		return nil, errGuestNotFound
	}
	if err := mayTakeIn(snap, sub, visit.Link); err != nil {
		return nil, err
	}
	m := &Membership{ID: id, CameAt: visit.Since, LinkOwnerID: visit.Link.Creator, ChannelID: visit.Link.Channel, Place: Place{Scope: visit.Link.Kind},
		Permissions: snap.NewMember(), WriteWaitMinutes: minutes(snap.GuestWait(perm.GuestChat)), SpeakWaitMinutes: minutes(snap.GuestWait(perm.GuestTalk))}
	if visit.Link.Post != uuid.Nil {
		m.PostID = &visit.Link.Post
	}
	err = a.DB.QueryRow(ctx, `
		SELECT u.display_name, g.signup_asked_at, g.signup_by, COALESCE(b.display_name, ''), o.display_name, c.name, COALESCE(p.title, ''), l.id
		FROM guests g JOIN users u ON u.id = g.user_id AND u.is_guest JOIN guest_links l ON l.id = g.link_id
		JOIN users o ON o.id = l.created_by JOIN channels c ON c.id = l.channel_id
		LEFT JOIN messages p ON p.id = l.post_id LEFT JOIN users b ON b.id = g.signup_by
		WHERE g.user_id = $1 AND g.ended_at IS NULL`, id).
		Scan(&m.Name, &m.AskedAt, &m.AllowedByID, &m.AllowedByName, &m.LinkOwnerName, &m.Place.Name, &m.Place.Title, &m.LinkID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, errGuestNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("read a guest who may become a member: %w", err)
	}
	if stands, err := yesStands(ctx, a.DB, snap, m.AllowedByID, visit.Link); err != nil {
		return nil, err
	} else if !stands {
		m.AllowedByID, m.AllowedByName = nil, ""
	}
	m.CanTakeBack = m.AllowedByID != nil && (*m.AllowedByID == sub.ID || managesInvites(snap, sub))
	if m.SameName, err = memberCalled(ctx, a.DB, m.Name); err != nil {
		return nil, err
	}
	m.Sees, err = newMemberSees(ctx, a.DB, snap, sub)
	return m, err
}

// memberCalled reports whether a member has the name, as it looks to a reader.
func memberCalled(ctx context.Context, q db.Querier, name string) (bool, error) {
	rows, _ := q.Query(ctx, `SELECT display_name FROM users WHERE NOT is_guest AND NOT is_bot AND deleted_at IS NULL`)
	want, same := httpx.NameSkeleton(name), false
	var have string
	_, err := pgx.ForEachRow(rows, []any{&have}, func() error {
		same = same || httpx.NameSkeleton(have) == want
		return nil
	})
	if err != nil {
		return false, fmt.Errorf("look for a member of that name: %w", err)
	}
	return same, nil
}

// newMemberSees lists the channels every new member sees; those that sub does
// not see are not named.
func newMemberSees(ctx context.Context, q db.Querier, snap *perm.Snapshot, sub perm.Subject) ([]Channel, error) {
	rows, _ := q.Query(ctx, `SELECT id, name, type FROM channels ORDER BY sort_order, name, id`)
	all, err := pgx.CollectRows(rows, pgx.RowToStructByPos[Channel])
	if err != nil {
		return nil, fmt.Errorf("list what a new member sees: %w", err)
	}
	out := []Channel{}
	for _, c := range all {
		if snap.EveryoneCanView(c.ID) && snap.Channel(sub, c.ID).Has(perm.ViewChannel) {
			out = append(out, c)
		}
	}
	return out, nil
}

// allow lets a guest who asked sign up, on sub's word. Allowing it twice
// changes nothing.
func (a *API) allow(ctx context.Context, sub perm.Subject, id uuid.UUID) error {
	return pgx.BeginFunc(ctx, a.DB, func(tx pgx.Tx) error {
		if err := raid.LockGuestEntry(ctx, tx); err != nil {
			return err
		}
		if err := lockActive(ctx, tx, sub.ID, errGuestNotFound); err != nil {
			return err
		}
		snap, link, err := a.lockVisit(ctx, tx, id)
		if err != nil {
			return err
		}
		if err := mayTakeIn(snap, sub, link); err != nil {
			return err
		}
		already, err := allowedBefore(ctx, tx, snap, sub, id, link)
		if err != nil || already {
			return err
		}
		if err := auth.CheckMemberInviteCaps(ctx, tx, sub.ID, managesInvites(snap, sub)); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE guests SET signup_by = $2 WHERE user_id = $1`, id, sub.ID); err != nil {
			return fmt.Errorf("allow a guest to become a member: %w", err)
		}
		return a.recordGuest(ctx, tx, "guest.take_in", id, link.Channel)
	})
}

// allowedBefore reports whether sub allows it already, and refuses where the
// guest has not asked or somebody else's yes stands.
func allowedBefore(ctx context.Context, tx pgx.Tx, snap *perm.Snapshot, sub perm.Subject, id uuid.UUID, link perm.GuestLink) (bool, error) {
	asked, by, err := signupState(ctx, tx, id)
	switch {
	case err != nil:
		return false, err
	case !asked:
		return false, errNotAsked
	case by != nil && *by == sub.ID:
		return true, nil
	}
	stands, err := yesStands(ctx, tx, snap, by, link)
	if err == nil && stands {
		err = errAllowed
	}
	return false, err
}

// yesStands reports whether the member who allowed a guest to sign up still
// may. One who may not any more is not in the way of the next. Their account is
// read and not locked: it would have to come before the guest's.
func yesStands(ctx context.Context, q db.Querier, snap *perm.Snapshot, by *uuid.UUID, link perm.GuestLink) (bool, error) {
	if by == nil || mayTakeIn(snap, perm.Subject{ID: *by}, link) != nil {
		return false, nil
	}
	var active bool
	if err := q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM users WHERE id = $1 AND NOT is_guest AND NOT `+auth.InactiveSQL("")+`)`, *by).Scan(&active); err != nil {
		return false, fmt.Errorf("look up who allowed a sign-up: %w", err)
	}
	return active, nil
}

// takeBack withdraws the permission: the one who gave it may, and holders of
// Manage invites who see the place.
func (a *API) takeBack(ctx context.Context, sub perm.Subject, id uuid.UUID) error {
	return pgx.BeginFunc(ctx, a.DB, func(tx pgx.Tx) error {
		if err := lockActor(ctx, tx, sub, errGuestNotFound); err != nil {
			return err
		}
		snap, link, err := a.lockVisit(ctx, tx, id)
		if err != nil {
			return err
		}
		_, by, err := signupState(ctx, tx, id)
		if err != nil {
			return err
		}
		gave := by != nil && *by == sub.ID
		if !gave && (!managesInvites(snap, sub) || !snap.Channel(sub, link.Channel).Has(perm.ViewChannel)) {
			return errGuestNotFound
		}
		if by == nil {
			return nil
		}
		if _, err := tx.Exec(ctx, `UPDATE guests SET signup_by = NULL WHERE user_id = $1`, id); err != nil {
			return fmt.Errorf("take back a membership: %w", err)
		}
		return a.recordGuest(ctx, tx, "guest.take_back", id, link.Channel)
	})
}

// lockActive holds the account of a member who is neither blocked nor gone.
func lockActive(ctx context.Context, tx pgx.Tx, id uuid.UUID, gone error) error {
	return lockRow(ctx, tx, gone, `SELECT 1 FROM users WHERE id = $1 AND NOT is_guest AND NOT `+auth.InactiveSQL("")+` FOR KEY SHARE`, id)
}

// lockVisit holds the account of a guest whose visit is running, and reads the
// permissions after that. Whoever ends the visit or signs up waits.
func (a *API) lockVisit(ctx context.Context, tx pgx.Tx, id uuid.UUID) (*perm.Snapshot, perm.GuestLink, error) {
	if err := lockRow(ctx, tx, errGuestNotFound, `SELECT 1 FROM users WHERE id = $1 AND is_guest FOR UPDATE`, id); err != nil {
		return nil, perm.GuestLink{}, err
	}
	snap, err := a.Perms.SnapshotTx(ctx, tx)
	if err != nil {
		return nil, perm.GuestLink{}, err
	}
	visit, _, ok := snap.Guest(id)
	if !ok {
		return nil, perm.GuestLink{}, errGuestNotFound
	}
	return snap, visit.Link, nil
}

// signupState reads whether a guest asked to become a member and who allows
// it, and holds the visit.
func signupState(ctx context.Context, tx pgx.Tx, id uuid.UUID) (asked bool, by *uuid.UUID, err error) {
	err = tx.QueryRow(ctx, `SELECT signup_asked_at IS NOT NULL, signup_by FROM guests WHERE user_id = $1 AND ended_at IS NULL FOR UPDATE`, id).Scan(&asked, &by)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil, errGuestNotFound
	}
	if err != nil {
		return false, nil, fmt.Errorf("read a visit: %w", err)
	}
	return asked, by, nil
}

// recordGuest writes an audit entry about a guest at a place.
func (a *API) recordGuest(ctx context.Context, tx pgx.Tx, action string, id, channel uuid.UUID) error {
	return a.Audit.RecordTx(ctx, tx, audit.Entry{Action: action, TargetType: "user", TargetID: id.String(), ChannelID: &channel})
}
