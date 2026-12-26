package guest

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/audit"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/automod"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/raid"
	"github.com/mnema-xyz/talk/v4/internal/safego"
)

var errNotAllowed = httpx.ErrForbidden("nobody allows you to become a member right now")

// SignupRequest is the body of POST /api/guest/signup.
type SignupRequest struct {
	Username string `json:"username" minLength:"2" maxLength:"32"`
	Password string `json:"password" minLength:"10" maxLength:"72"`
}

// signUp makes a member of a guest whom somebody allowed it. The name, the id
// and what they wrote stay. It returns the token version of the new account.
func (a *API) signUp(ctx context.Context, v *Visitor, req SignupRequest) (*auth.User, int, error) {
	username := auth.NormalizeUsername(req.Username)
	if err := auth.ValidateUsername(username); err != nil {
		return nil, 0, err
	}
	if err := auth.ValidatePassword(req.Password); err != nil {
		return nil, 0, err
	}
	if !v.Allowed {
		return nil, 0, errNotAllowed // before the work of the hash; asked again below
	}
	hash, err := auth.HashPasswordCtx(ctx, req.Password)
	if err != nil {
		return nil, 0, fmt.Errorf("hash password: %w", err)
	}
	var u *auth.User
	var version int
	err = pgx.BeginFunc(ctx, a.DB, func(tx pgx.Tx) (err error) {
		u, version, err = a.signUpTx(ctx, tx, v, username, hash)
		return err
	})
	if err != nil {
		if u != nil { // the answer to the commit may be what got lost
			a.Perms.Invalidate()
		}
		return nil, 0, err
	}
	a.becameMember(ctx, u)
	return u, version, nil
}

// signUpTx takes the locks in the order membership.go names, and asks
// everything under them.
func (a *API) signUpTx(ctx context.Context, tx pgx.Tx, v *Visitor, username, hash string) (*auth.User, int, error) {
	if err := raid.LockSignup(ctx, tx); err != nil {
		return nil, 0, err
	}
	if err := raid.CheckGuestEntry(ctx, tx); err != nil {
		return nil, 0, err
	}
	giver, err := a.lockGiver(ctx, tx, v.ID)
	if err != nil {
		return nil, 0, err
	}
	snap, link, err := a.lockVisit(ctx, tx, v.ID)
	if errors.Is(err, errGuestNotFound) {
		err = errNoVisit
	}
	if err == nil && a.ending.has(v.ID) { // over since the request came in, and not stored yet
		err = errNoVisit
	}
	if err != nil {
		return nil, 0, err
	}
	_, by, err := signupState(ctx, tx, v.ID)
	switch {
	case errors.Is(err, errGuestNotFound):
		return nil, 0, errNoVisit
	case err != nil:
		return nil, 0, err
	case by == nil || *by != giver, mayTakeIn(snap, perm.Subject{ID: giver}, link) != nil:
		return nil, 0, errNotAllowed
	}
	u, version, err := makeMember(ctx, tx, v, username, hash, giver)
	if err != nil {
		return nil, 0, err
	}
	ch := link.Channel
	return u, version, a.Audit.RecordTx(ctx, tx, audit.Entry{Action: "guest.sign_up", ActorID: &u.ID, ActorName: u.Username,
		TargetType: "user", TargetID: u.ID.String(), TargetName: u.Username, ChannelID: &ch, Details: map[string]any{"taken_in_by": giver.String()}})
}

// lockGiver holds the account of the member who allows this guest to sign up.
func (a *API) lockGiver(ctx context.Context, tx pgx.Tx, guest uuid.UUID) (uuid.UUID, error) {
	var by *uuid.UUID
	err := tx.QueryRow(ctx, `SELECT signup_by FROM guests WHERE user_id = $1 AND ended_at IS NULL`, guest).Scan(&by)
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, errNoVisit
	}
	if err != nil {
		return uuid.Nil, fmt.Errorf("read who allows a sign-up: %w", err)
	}
	if by == nil {
		return uuid.Nil, errNotAllowed
	}
	return *by, lockActive(ctx, tx, *by, errNotAllowed)
}

// makeMember turns the guest's account into a member's and deletes the visit.
// The account counts as new from now on: for the limit of sign-ups, for a raid
// and for the waits of new members.
func makeMember(ctx context.Context, tx pgx.Tx, v *Visitor, username, hash string, giver uuid.UUID) (*auth.User, int, error) {
	var taken bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM users WHERE LOWER(username) = LOWER($1))`, username).Scan(&taken); err != nil {
		return nil, 0, fmt.Errorf("look up a username: %w", err)
	}
	if taken {
		return nil, 0, auth.ErrUsernameTaken
	}
	var version int
	u, err := auth.ScanUser(tx.QueryRow(ctx, `
		UPDATE users SET is_guest = FALSE, username = $2, password_hash = $3, taken_in_by = $4,
			created_at = NOW(), updated_at = NOW(), token_version = token_version + 1
		WHERE id = $1 AND is_guest AND token_version = $5 RETURNING `+auth.UserColumns+`, token_version`,
		v.ID, username, hash, giver, v.TokenVersion), &version)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return nil, 0, errNoVisit
	case db.IsUniqueViolation(err):
		return nil, 0, auth.ErrUsernameTaken
	case err != nil:
		return nil, 0, fmt.Errorf("make a member of a guest: %w", err)
	}
	if _, err := tx.Exec(ctx, `DELETE FROM guests WHERE user_id = $1`, v.ID); err != nil {
		return nil, 0, fmt.Errorf("delete a visit: %w", err)
	}
	return u, version, nil
}

// becameMember makes it felt: the guest's connections hear why they close
// (first, or the change of rights tells them something else), the rights of a
// member count, everybody has a new member, and raid
// protection counts the join. The connections are closed by themselves: a
// member's page may be connected already.
func (a *API) becameMember(ctx context.Context, u *auth.User) {
	if a.Rooms != nil {
		a.Rooms.EndGuest(u.ID, wire.GuestSignedUp)
		safego.AfterFunc("guest_signed_up", noticeTime, safego.Crash, func() { a.Rooms.CloseGuest(u.ID) })
	}
	a.Perms.Changed([]uuid.UUID{u.ID})
	if a.Events != nil {
		a.Events.Broadcast(auth.MemberJoined(u.Public()))
	}
	automod.Of(a.DB).OnJoin(ctx, u.ID)
	slog.Info("a guest became a member", "user", u.ID)
}
