package sysnotice

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/userdata"
)

// accountData is the notices in an export and an erasure.
type accountData struct{}

// RegisterAccountData adds the export file and the erasure statements.
func RegisterAccountData(r *userdata.Registry) {
	var d accountData
	r.Register(d, d)
}

func (accountData) Export(ctx context.Context, q db.Querier, user uuid.UUID, _ userdata.Channels, limits userdata.Limits) ([]userdata.File, error) {
	type notice struct {
		Kind      string     `json:"kind" db:"kind"`
		By        string     `json:"by" db:"actor_name"`
		Count     int        `json:"count" db:"count"`
		CreatedAt time.Time  `json:"created_at" db:"created_at"`
		LastAt    time.Time  `json:"last_at" db:"last_at"`
		ReadAt    *time.Time `json:"read_at" db:"read_at"`
	}
	return []userdata.File{{
		Name: "system_notices.json", Order: userdata.FileSystemNotices,
		Build: func() (any, bool, error) {
			rows, cut, err := userdata.FetchRows[notice](ctx, q, limits.MaxRows, `SELECT kind, actor_name, count, created_at, last_at, read_at
		FROM system_notices WHERE user_id = $1 ORDER BY created_at LIMIT $2`, user)
			if err != nil {
				return nil, false, err
			}
			return userdata.AsList(rows), cut, nil
		},
	}}, nil
}

// Erase removes the person's notices, and their name from those of others: a
// former Owner may have looked at somebody's totals.
func (accountData) Erase() []userdata.Step {
	return []userdata.Step{
		{Order: userdata.OrderSystemNotices, SQL: `DELETE FROM system_notices WHERE user_id = $1`},
		{Order: userdata.OrderSystemNoticeActor, SQL: `UPDATE system_notices SET actor_id = NULL, actor_name = '' WHERE actor_id = $1`},
	}
}
