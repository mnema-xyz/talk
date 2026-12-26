package talknotice

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/userdata"
)

// accountData is the bells and the switch in an export and an erasure. It does
// not ask whether the feature is open: what is stored is the member's.
type accountData struct{}

// RegisterAccountData adds the export file and the erasure statements.
func RegisterAccountData(r *userdata.Registry) {
	var d accountData
	r.Register(d, d)
}

type exportedSettings struct {
	MayBeNamed bool       `json:"may_be_named" db:"may_be_named"`
	StartedAt  *time.Time `json:"last_started_at" db:"started_at"`
	QuietFrom  int        `json:"quiet_from_minute" db:"quiet_from"`
	QuietTo    int        `json:"quiet_to_minute" db:"quiet_to"`
	TimeZone   *string    `json:"time_zone" db:"time_zone"`
}

type exportedTalk struct {
	ChannelID   uuid.UUID  `json:"-" db:"channel_id"`
	ChannelName string     `json:"channel_name" db:"channel_name"`
	Bell        bool       `json:"bell" db:"bell"`
	ToldAt      *time.Time `json:"told_at" db:"told_at"`
}

// exported is talk_notices.json. Settings is null for a member who never
// changed one.
type exported struct {
	Settings *exportedSettings `json:"settings"`
	Talks    []any             `json:"talks"`
}

func (accountData) Export(ctx context.Context, q db.Querier, user uuid.UUID, channels userdata.Channels, limits userdata.Limits) ([]userdata.File, error) {
	return []userdata.File{{
		Name: "talk_notices.json", Order: userdata.FileTalkNotices,
		Build: func() (any, bool, error) { return export(ctx, q, user, channels, limits.MaxRows) },
	}}, nil
}

func export(ctx context.Context, q db.Querier, user uuid.UUID, channels userdata.Channels, maxRows int) (any, bool, error) {
	settings, err := exportSettings(ctx, q, user)
	if err != nil {
		return nil, false, err
	}
	talks, cut, err := userdata.FetchRows[exportedTalk](ctx, q, maxRows, `SELECT n.channel_id, c.name AS channel_name, n.bell, n.told_at
		FROM talk_notices n JOIN channels c ON c.id = n.channel_id WHERE n.user_id = $1 ORDER BY n.channel_id LIMIT $2`, user)
	if err != nil {
		return nil, false, err
	}
	visible := make([]exportedTalk, 0, len(talks))
	for _, row := range talks {
		if channels.Has(row.ChannelID) { // drop Talks the member can no longer see
			visible = append(visible, row)
		}
	}
	return exported{Settings: settings, Talks: userdata.AsList(visible)}, cut, nil
}

func exportSettings(ctx context.Context, q db.Querier, user uuid.UUID) (*exportedSettings, error) {
	rows, err := q.Query(ctx, `SELECT may_be_named, started_at, quiet_from, quiet_to, time_zone FROM talk_notice_prefs WHERE user_id = $1`, user)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectExactlyOneRow(rows, pgx.RowToAddrOfStructByName[exportedSettings])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return out, err
}

func (accountData) Erase() []userdata.Step {
	return []userdata.Step{
		{Order: userdata.OrderTalkBells, SQL: `DELETE FROM talk_notices WHERE user_id = $1`},
		{Order: userdata.OrderTalkNoticePrefs, SQL: `DELETE FROM talk_notice_prefs WHERE user_id = $1`},
	}
}
