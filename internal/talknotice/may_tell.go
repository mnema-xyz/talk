package talknotice

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/communityevents/recurrence"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/push"
)

const (
	// DefaultTellCooldown is the per-Talk and per-member rolling window ("once
	// an evening is 16 hours, not a date").
	DefaultTellCooldown = 16 * time.Hour
	// DefaultMaxToldPerWindow is the cap per member across all Talks in 16 hours.
	DefaultMaxToldPerWindow = 4
	// DefaultStartCooldown is how often one member may start a waiting notice.
	DefaultStartCooldown = 12 * time.Hour
)

type tellPlan struct {
	channelName string
	channelSlug string
	names       []push.TalkNoticePerson
}

type recipientRow struct {
	quietFrom int
	quietTo   int
	timeZone  *string
	now       time.Time
}

type bellTalk struct {
	name      string
	slug      string
	isLobby   bool
	userLimit int
}

// mayTell is the single place that decides whether member may be told about
// waiting members in talk right now, and which names they may see. It runs
// with fresh permissions and fresh database state, and is called again right
// before the push is claimed and queued.
func (s *Sender) mayTell(ctx context.Context, q db.Querier, member, talk, starter uuid.UUID, starterClaimed bool, waiting []uuid.UUID) (tellPlan, bool, error) {
	if len(waiting) == 0 {
		return tellPlan{}, false, nil
	}
	if ok, err := s.recipientAvailable(ctx, q, member, talk); err != nil || !ok {
		return tellPlan{}, false, err
	}
	ch, ok, err := s.talkAccessible(ctx, q, member, talk)
	if err != nil || !ok {
		return tellPlan{}, false, err
	}
	names, err := visibleWaitingNames(ctx, q, member, waiting)
	if err != nil || len(names) == 0 {
		return tellPlan{}, false, err
	}
	if !starterClaimed {
		if ok, err := starterMayStart(ctx, q, starter, s.dbNow()); err != nil || !ok {
			return tellPlan{}, false, err
		}
	}
	return tellPlan{channelName: ch.name, channelSlug: ch.slug, names: names}, true, nil
}

func (s *Sender) recipientAvailable(ctx context.Context, q db.Querier, member, talk uuid.UUID) (bool, error) {
	rec, ok, err := loadRecipient(ctx, q, member, talk, s.dbNow())
	if err != nil || !ok {
		return false, err
	}
	if inQuietHours(rec.now, rec.quietFrom, rec.quietTo, rec.timeZone) {
		return false, nil
	}
	if quiet, err := s.Push.EventQuiet(ctx, member, &talk); err != nil || quiet {
		return false, err
	}
	return !s.InAnyTalk(member), nil
}

func (s *Sender) talkAccessible(ctx context.Context, q db.Querier, member, talk uuid.UUID) (bellTalk, bool, error) {
	snap, err := s.Perms.Snapshot(ctx)
	if err != nil {
		return bellTalk{}, false, fmt.Errorf("load permissions: %w", err)
	}
	perms := snap.Channel(perm.Subject{ID: member}, talk)
	if !perms.Has(perm.ViewChannel | perm.Connect) {
		return bellTalk{}, false, nil
	}
	ch, ok, err := loadBellTalk(ctx, q, talk)
	if err != nil || !ok {
		return bellTalk{}, false, err
	}
	if !ch.isLobby && ch.userLimit > 0 && len(s.VoiceMembers(talk)) >= ch.userLimit && !perms.Has(perm.DisconnectMembers) {
		return bellTalk{}, false, nil
	}
	return ch, true, nil
}

// inQuietHours reports whether at falls inside [fromMin, toMin) in timeZone.
// Missing or unknown time zones fail closed so a malformed row never wakes a
// member at night.
func inQuietHours(at time.Time, fromMin, toMin int, timeZone *string) bool {
	if fromMin == toMin {
		return false
	}
	if timeZone == nil || *timeZone == "" {
		return true
	}
	loc, err := recurrence.LoadZone(*timeZone)
	if err != nil {
		return true
	}
	local := at.In(loc)
	minute := local.Hour()*60 + local.Minute()
	if fromMin < toMin {
		return minute >= fromMin && minute < toMin
	}
	return minute >= fromMin || minute < toMin
}

// loadRecipient verifies the recipient is an active non-guest, non-bot member
// with the bell on and within both 16-hour caps.
func loadRecipient(ctx context.Context, q db.Querier, member, talk uuid.UUID, now *time.Time) (recipientRow, bool, error) {
	var r recipientRow
	err := q.QueryRow(ctx, `
		SELECT COALESCE(p.quiet_from, 1380), COALESCE(p.quiet_to, 540), p.time_zone, COALESCE($3::timestamptz, NOW())
		FROM users u
		JOIN talk_notices n ON n.user_id = u.id AND n.channel_id = $2
		LEFT JOIN talk_notice_prefs p ON p.user_id = u.id
		WHERE u.id = $1
		  AND NOT u.is_guest
		  AND NOT u.is_bot
		  AND u.deleted_at IS NULL
		  AND u.disabled_at IS NULL
		  AND u.banned_at IS NULL
		  AND n.bell
		  AND (n.told_at IS NULL OR n.told_at <= COALESCE($3::timestamptz, NOW()) - make_interval(secs => $4))
		  AND (SELECT COUNT(*) FROM talk_notices o
		       WHERE o.user_id = u.id
		         AND o.told_at > COALESCE($3::timestamptz, NOW()) - make_interval(secs => $4)) < $5`,
		member, talk, now, DefaultTellCooldown.Seconds(), DefaultMaxToldPerWindow,
	).Scan(&r.quietFrom, &r.quietTo, &r.timeZone, &r.now)
	if errors.Is(err, pgx.ErrNoRows) {
		return recipientRow{}, false, nil
	}
	if err != nil {
		return recipientRow{}, false, fmt.Errorf("load notice recipient: %w", err)
	}
	return r, true, nil
}

func loadBellTalk(ctx context.Context, q db.Querier, talk uuid.UUID) (bellTalk, bool, error) {
	var ch bellTalk
	err := q.QueryRow(ctx, `
		SELECT name, COALESCE(slug, ''), is_lobby, user_limit
		FROM channels
		WHERE id = $1 AND type = 'voice' AND NOT is_temp AND dm_id IS NULL`, talk,
	).Scan(&ch.name, &ch.slug, &ch.isLobby, &ch.userLimit)
	if errors.Is(err, pgx.ErrNoRows) {
		return bellTalk{}, false, nil
	}
	if err != nil {
		return bellTalk{}, false, fmt.Errorf("load bell talk: %w", err)
	}
	return ch, true, nil
}

// visibleWaitingNames returns the subset of waiting who may be named to member
// in join order: guests, bots, erased accounts, switch-off members, member
// themselves, and anyone blocked in either direction are left out.
func visibleWaitingNames(ctx context.Context, q db.Querier, member uuid.UUID, waiting []uuid.UUID) ([]push.TalkNoticePerson, error) {
	rows, err := q.Query(ctx, `
		SELECT u.id, u.display_name, u.username
		FROM users u
		LEFT JOIN talk_notice_prefs p ON p.user_id = u.id
		WHERE u.id = ANY($1)
		  AND u.id <> $2
		  AND NOT u.is_guest
		  AND NOT u.is_bot
		  AND u.deleted_at IS NULL
		  AND COALESCE(p.may_be_named, $3)
		  AND NOT EXISTS (
		      SELECT 1 FROM user_blocks ub
		      WHERE (ub.blocker_id = $2 AND ub.blocked_id = u.id)
		         OR (ub.blocker_id = u.id AND ub.blocked_id = $2)
		  )`, waiting, member, namedByDefault)
	if err != nil {
		return nil, fmt.Errorf("load waiting names: %w", err)
	}
	defer rows.Close()
	byID := map[uuid.UUID]push.TalkNoticePerson{}
	for rows.Next() {
		var id uuid.UUID
		var p push.TalkNoticePerson
		if err := rows.Scan(&id, &p.DisplayName, &p.Username); err != nil {
			return nil, fmt.Errorf("load waiting names: %w", err)
		}
		byID[id] = p
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("load waiting names: %w", err)
	}
	out := make([]push.TalkNoticePerson, 0, len(byID))
	for _, id := range waiting {
		if p, ok := byID[id]; ok {
			out = append(out, p)
		}
	}
	return out, nil
}

func starterMayStart(ctx context.Context, q db.Querier, starter uuid.UUID, now *time.Time) (bool, error) {
	var ok bool
	err := q.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM users u
			LEFT JOIN talk_notice_prefs p ON p.user_id = u.id
			WHERE u.id = $1
			  AND NOT u.is_guest
			  AND NOT u.is_bot
			  AND u.deleted_at IS NULL
			  AND COALESCE(p.may_be_named, $2)
			  AND (p.started_at IS NULL
			       OR p.started_at <= COALESCE($3::timestamptz, NOW()) - make_interval(secs => $4))
		)`, starter, namedByDefault, now, DefaultStartCooldown.Seconds()).Scan(&ok)
	if err != nil {
		return false, fmt.Errorf("check starter cooldown: %w", err)
	}
	return ok, nil
}
