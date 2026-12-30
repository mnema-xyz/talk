package sysnotice

import (
	"context"
	"fmt"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
)

// Kinds about a "Who's in?" (internal/round) the member asked or said yes to. Such a
// notice holds the kind and the round, no name and no text of anybody.
const (
	// KindRoundReady: it takes place.
	KindRoundReady = "round_ready"
	// KindRoundOff: it was called off, or ended without enough people.
	KindRoundOff = "round_off"
)

// WriteRound writes a notice of kind about the round for each of the members.
// It locks their rows first, in one order, so an account that is being erased
// is waited for and then left out.
func WriteRound(ctx context.Context, q db.Querier, kind string, round uuid.UUID, members []uuid.UUID) error {
	_, err := q.Exec(ctx, `
		WITH there AS (SELECT id FROM users WHERE id = ANY($3) AND deleted_at IS NULL AND NOT is_guest ORDER BY id FOR KEY SHARE)
		INSERT INTO system_notices (user_id, kind, actor_name, round_id) SELECT id, $1, '', $2 FROM there`, kind, round, members)
	if err != nil {
		return fmt.Errorf("write round notices: %w", err)
	}
	return nil
}

// Changed has the members' own sessions fetch their notices again.
func Changed(pub events.Publisher, members []uuid.UUID) {
	if len(members) > 0 {
		pub.SendToUsers(members, wire.SystemNoticesChanged{})
	}
}
