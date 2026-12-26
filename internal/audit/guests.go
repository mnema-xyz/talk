package audit

import (
	"context"
	"fmt"
	"maps"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// nameGuests gives the guests in an entry (who acted, who it is about, whose
// message it was) the name they came in with. Callers pass usernames, and a
// guest's is a random one nobody has seen. Entries without a guest's id, which
// is told by its form, ask the database nothing.
func (e *Entry) nameGuests(ctx context.Context, q db.Querier) error {
	target, _ := uuid.Parse(e.TargetID)
	if e.TargetType != "user" {
		target = uuid.Nil
	}
	author, _ := e.Details["author_id"].(uuid.UUID)
	var actor uuid.UUID
	if e.ActorID != nil {
		actor = *e.ActorID
	}
	if !perm.WasGuest(actor) && !perm.WasGuest(target) && !perm.WasGuest(author) {
		return nil
	}
	rows, err := q.Query(ctx, `SELECT id, display_name FROM users WHERE id = ANY($1) AND is_guest`, []uuid.UUID{actor, target, author})
	if err != nil {
		return fmt.Errorf("name guests: %w", err)
	}
	type person struct {
		ID   uuid.UUID
		Name string
	}
	guests, err := pgx.CollectRows(rows, pgx.RowToStructByPos[person])
	if err != nil {
		return fmt.Errorf("name guests: %w", err)
	}
	for _, g := range guests {
		if g.ID == actor {
			e.ActorName = g.Name
		}
		if g.ID == target {
			e.TargetName = g.Name
		}
		if _, named := e.Details["author_name"]; named && g.ID == author {
			e.Details = maps.Clone(e.Details)
			e.Details["author_name"] = g.Name
		}
	}
	return nil
}
