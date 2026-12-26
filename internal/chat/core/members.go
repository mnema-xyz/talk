package core

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/activity"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
)

// Member is a member as the member list shows them.
type Member struct {
	auth.User
	// RoleIDs are the member's custom roles, highest first.
	RoleIDs []uuid.UUID `json:"role_ids,omitempty" binding:"optional" format:"uuid"`
	// TimeoutUntil is set while the member is timed out: they can read but
	// not post, react, speak or join Talks.
	TimeoutUntil *time.Time `json:"timeout_until,omitempty" binding:"optional" format:"date-time"`
	// IsBot is true for a bot account (see doc/bots.md). Bots hold the
	// built-in Bot role; webhook authors are never listed.
	IsBot bool `json:"is_bot,omitempty" binding:"optional"`
	// AddedBy is the member who created the bot, when known.
	AddedBy *uuid.UUID `json:"added_by,omitempty" binding:"optional" format:"uuid"`
	// Activity are the stored totals with the switches that decide who may see
	// them; an answer gets them through activity.Show only.
	Activity activity.Totals `json:"-"`
}

// GetAllMembers lists active accounts, admins first, then by display name:
// people and bots (an enabled bot is a member; the hidden accounts of
// incoming webhooks are not). Their totals are in Activity, not yet in the
// fields an answer shows. The message counter is maintained by triggers
// (migration 0012), so this does not scan the messages table.
func GetAllMembers(ctx context.Context, p *db.Pool) ([]Member, error) {
	return queryMembers(ctx, p, "")
}

// GetMember reads one member the member list would show (errMemberNotFound
// for anybody else).
func GetMember(ctx context.Context, p *db.Pool, id uuid.UUID) (*Member, error) {
	list, err := queryMembers(ctx, p, "AND u.id = $1", id)
	if err != nil {
		return nil, err
	}
	if len(list) == 0 {
		return nil, ErrUnknownUser
	}
	return &list[0], nil
}

var ErrUnknownUser = httpx.ErrNotFound("unknown user").WithDiscordCode(httpx.DiscordCodeUnknownUser)

// queryMembers runs the member query; extra narrows its WHERE clause.
func queryMembers(ctx context.Context, p *db.Pool, extra string, args ...any) ([]Member, error) {
	rows, err := p.Query(ctx, `
		SELECT u.id, u.username, u.display_name, u.is_guest, u.bio, u.role, u.avatar_s3_key, `+auth.StatusSQLFor("u.")+`, u.created_at,
		       b.id IS NOT NULL, b.created_by, `+activity.SQLFor("u.")+`
		FROM users u LEFT JOIN bots b ON b.user_id = u.id
		WHERE `+auth.ActiveSQL("u")+` AND (NOT u.is_bot OR (b.id IS NOT NULL AND NOT b.disabled)) AND NOT u.is_guest `+extra+`
		ORDER BY CASE WHEN u.role = 'admin' THEN 0 ELSE 1 END, u.display_name`, args...)
	if err != nil {
		return nil, fmt.Errorf("query members: %w", err)
	}
	defer rows.Close()

	members := make([]Member, 0)
	for rows.Next() {
		var m Member
		var avatar *string
		targets := append([]any{&m.ID, &m.Username, &m.DisplayName, &m.IsGuest, &m.Bio, &m.Role, &avatar, &m.StatusText, &m.StatusExpiresAt, &m.CreatedAt,
			&m.IsBot, &m.AddedBy}, m.Activity.Targets()...)
		if err := rows.Scan(targets...); err != nil {
			return nil, err
		}
		m.AvatarURL = auth.AvatarURL(avatar)
		members = append(members, m)
	}
	return members, rows.Err()
}
