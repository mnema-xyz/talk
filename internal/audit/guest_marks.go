package audit

import (
	"context"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// markGuests says which actors and targets of a page are guests. Only ids with
// a guest's mark can be one, so a page without any asks the database nothing.
func (l *Log) markGuests(ctx context.Context, entries []Item) error {
	var ids []uuid.UUID
	for _, e := range entries {
		for _, id := range []uuid.UUID{e.actorUUID(), e.targetUUID()} {
			if perm.WasGuest(id) {
				ids = append(ids, id)
			}
		}
	}
	if len(ids) == 0 {
		return nil
	}
	rows, err := l.DB.Query(ctx, `SELECT id FROM users WHERE id = ANY($1) AND is_guest`, ids)
	if err != nil {
		return fmt.Errorf("mark guests: %w", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return fmt.Errorf("mark guests: %w", err)
	}
	guests := make(map[uuid.UUID]bool, len(found))
	for _, id := range found {
		guests[id] = true
	}
	for i := range entries {
		entries[i].ActorIsGuest = guests[entries[i].actorUUID()]
		entries[i].TargetIsGuest = guests[entries[i].targetUUID()]
	}
	return nil
}

func (e Item) actorUUID() uuid.UUID {
	if e.ActorID == nil {
		return uuid.Nil
	}
	return *e.ActorID
}

// targetUUID is the account the entry is about, uuid.Nil when it is about
// something else.
func (e Item) targetUUID() uuid.UUID {
	if e.TargetType != "user" {
		return uuid.Nil
	}
	id, err := uuid.Parse(e.TargetID)
	if err != nil {
		return uuid.Nil
	}
	return id
}
