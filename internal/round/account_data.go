package round

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/userdata"
)

// accountData is the rounds in an export and an erasure.
type accountData struct{}

// RegisterAccountData adds the export file and the erasure statements.
func RegisterAccountData(r *userdata.Registry) {
	var d accountData
	r.Register(d, d)
}

// exportedRound is a round the member asked or said yes to. The question is in
// messages.json (only the asker wrote it); who else said yes is not exported.
type exportedRound struct {
	Role      string     `json:"role" db:"role"` // "asked" or "in"
	MessageID *uuid.UUID `json:"message_id" db:"message_id"`
	ChannelID *uuid.UUID `json:"channel_id" db:"channel_id"`
	TalkID    *uuid.UUID `json:"talk_id" db:"talk_id"`
	Needed    int        `json:"needed" db:"needed"`
	StartTime time.Time  `json:"start_time" db:"start_time"`
	At        time.Time  `json:"at" db:"at"` // when the member asked or said yes
}

func (accountData) Export(ctx context.Context, q db.Querier, user uuid.UUID, channels userdata.Channels, limits userdata.Limits) ([]userdata.File, error) {
	return []userdata.File{{
		Name: "rounds.json", Order: userdata.FileRounds,
		Build: func() (any, bool, error) { return exportRounds(ctx, q, user, channels, limits.MaxRows) },
	}}, nil
}

func exportRounds(ctx context.Context, q db.Querier, user uuid.UUID, channels userdata.Channels, maxRows int) (any, bool, error) {
	rows, cut, err := userdata.FetchRows[exportedRound](ctx, q, maxRows, `
		SELECT 'asked' AS role, message_id, channel_id, talk_id, needed, start_time, created_at AS at
		FROM rounds WHERE created_by = $1
		UNION ALL
		SELECT 'in', r.message_id, r.channel_id, r.talk_id, r.needed, r.start_time, a.created_at
		FROM round_answers a JOIN rounds r ON r.id = a.round_id WHERE a.user_id = $1
		ORDER BY at LIMIT $2`, user)
	if err != nil {
		return nil, false, err
	}
	// A channel the member cannot see any more is not named.
	visible := func(id *uuid.UUID) *uuid.UUID {
		if id == nil || !channels.Has(*id) {
			return nil
		}
		return id
	}
	for i := range rows {
		rows[i].ChannelID, rows[i].TalkID = visible(rows[i].ChannelID), visible(rows[i].TalkID)
	}
	return userdata.AsList(rows), cut, nil
}

// Erase removes the member's yeses and the rounds they asked: the message of a
// round stays, emptied, so nothing cascades from it.
func (accountData) Erase() []userdata.Step {
	return []userdata.Step{
		{Order: userdata.OrderRoundAnswers, SQL: `DELETE FROM round_answers WHERE user_id = $1`},
		{Order: userdata.OrderRounds, SQL: `DELETE FROM rounds WHERE created_by = $1`},
	}
}
