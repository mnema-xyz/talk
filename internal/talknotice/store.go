package talknotice

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
)

const (
	// maxBells is how many bells a member may have on, among the Talks they can
	// see.
	maxBells = 20
	// defaultQuietFrom is 23:00 in minutes after midnight.
	defaultQuietFrom = 1380
	// defaultQuietTo is 09:00 in minutes after midnight.
	defaultQuietTo = 540
	minutesPerDay  = 24 * 60
)

var (
	errTalkNotFound = httpx.ErrNotFound("channel not found")
	errTooManyBells = httpx.ErrConflict(fmt.Sprintf("you can turn on at most %d Talk bells; turn one off first", maxBells))
)

// loadSettings reads the member's switch, quiet hours and the Talks whose bell
// is on.
func loadSettings(ctx context.Context, q db.Querier, user uuid.UUID) (Settings, error) {
	out := Settings{MayBeNamed: namedByDefault, QuietFrom: defaultQuietFrom, QuietTo: defaultQuietTo, Bells: []uuid.UUID{}}
	err := q.QueryRow(ctx, `SELECT may_be_named, COALESCE(quiet_from, $2), COALESCE(quiet_to, $3) FROM talk_notice_prefs WHERE user_id = $1`,
		user, defaultQuietFrom, defaultQuietTo,
	).Scan(&out.MayBeNamed, &out.QuietFrom, &out.QuietTo)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return Settings{}, fmt.Errorf("load talk notice settings: %w", err)
	}
	if out.Bells, err = bellsOf(ctx, q, user); err != nil {
		return Settings{}, err
	}
	return out, nil
}

func bellsOf(ctx context.Context, q db.Querier, user uuid.UUID) ([]uuid.UUID, error) {
	rows, err := q.Query(ctx, `SELECT channel_id FROM talk_notices WHERE user_id = $1 AND bell ORDER BY channel_id`, user)
	if err != nil {
		return nil, fmt.Errorf("list talk bells: %w", err)
	}
	out, err := pgx.AppendRows([]uuid.UUID{}, rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, fmt.Errorf("list talk bells: %w", err)
	}
	return out, nil
}

func saveSettings(ctx context.Context, q db.Querier, user uuid.UUID, in SettingsInput) error {
	_, err := q.Exec(ctx, `
		INSERT INTO talk_notice_prefs (user_id, may_be_named, quiet_from, quiet_to, time_zone)
		VALUES ($1, COALESCE($2::boolean, $6), COALESCE($3::smallint, $7), COALESCE($4::smallint, $8), $5::text)
		ON CONFLICT (user_id) DO UPDATE SET
		  may_be_named = COALESCE($2::boolean, talk_notice_prefs.may_be_named),
		  quiet_from   = COALESCE($3::smallint, talk_notice_prefs.quiet_from),
		  quiet_to     = COALESCE($4::smallint, talk_notice_prefs.quiet_to),
		  time_zone    = COALESCE($5::text, talk_notice_prefs.time_zone)`,
		user, in.MayBeNamed, in.QuietFrom, in.QuietTo, in.TimeZone,
		namedByDefault, defaultQuietFrom, defaultQuietTo,
	)
	if err != nil {
		return fmt.Errorf("save talk notice settings: %w", err)
	}
	return nil
}

// hasOwnBell says whether a channel is a Talk with a bell of its own: not a
// temporary one, which counts as its lobby, and so not a conversation's
// either.
func hasOwnBell(ctx context.Context, q db.Querier, channel uuid.UUID) (bool, error) {
	var ok bool
	err := q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM channels WHERE id = $1 AND type = 'voice' AND NOT is_temp AND dm_id IS NULL)`, channel).Scan(&ok)
	if err != nil {
		return false, fmt.Errorf("load talk: %w", err)
	}
	return ok, nil
}

// ringBell turns the bell of a Talk on and keeps the zone that came with it.
// seen says which of the member's bells count against maxBells.
func ringBell(ctx context.Context, p *db.Pool, user, channel uuid.UUID, zone string, seen func(uuid.UUID) bool) error {
	err := pgx.BeginFunc(ctx, p, func(tx pgx.Tx) error {
		// Serialize one member's bells so the cap holds.
		if _, err := tx.Exec(ctx, `SELECT 1 FROM users WHERE id = $1 AND NOT is_guest FOR NO KEY UPDATE`, user); err != nil {
			return err
		}
		on, err := bellsOf(ctx, tx, user)
		if err != nil {
			return err
		}
		others := slices.DeleteFunc(on, func(id uuid.UUID) bool { return id == channel || !seen(id) })
		if len(others) >= maxBells {
			return errTooManyBells
		}
		if _, err := tx.Exec(ctx, `INSERT INTO talk_notices (user_id, channel_id, bell) VALUES ($1, $2, TRUE)
			ON CONFLICT (user_id, channel_id) DO UPDATE SET bell = TRUE`, user, channel); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO talk_notice_prefs (user_id, time_zone) VALUES ($1, $2)
			ON CONFLICT (user_id) DO UPDATE SET time_zone = EXCLUDED.time_zone`, user, zone)
		return err
	})
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.ConstraintName == "talk_notices_channel_id_fkey" {
		return errTalkNotFound // deleted meanwhile
	}
	return err
}

// silenceBell turns a bell off. The row stays: when the member was last told
// about the Talk still counts.
func silenceBell(ctx context.Context, q db.Querier, user, channel uuid.UUID) error {
	if _, err := q.Exec(ctx, `UPDATE talk_notices SET bell = FALSE WHERE user_id = $1 AND channel_id = $2`, user, channel); err != nil {
		return fmt.Errorf("turn talk bell off: %w", err)
	}
	return nil
}
