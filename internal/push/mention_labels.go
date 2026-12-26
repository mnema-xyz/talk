package push

import (
	"context"
	"log/slog"

	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/mention"
)

// mentioned is a person mentioned in a message by their username.
type mentioned struct {
	Username, Name string
	Guest          bool
}

type mentionedPeople []mentioned

// mentionedNames reads the display names of the people mentioned in content,
// so a push reads "@Mnemo" and not "@bot-3f9a...". People without a display
// name, and any read failure, leave the username.
func mentionedNames(ctx context.Context, q db.Querier, content string) mentionedPeople {
	names := mention.Names(content)
	if len(names) == 0 {
		return nil
	}
	var out mentionedPeople
	rows, err := q.Query(ctx, `SELECT lower(username), display_name, is_guest FROM users WHERE lower(username) = ANY($1) AND display_name <> ''`, names)
	if err == nil {
		out, err = pgx.CollectRows(rows, pgx.RowToStructByPos[mentioned])
	}
	if err != nil {
		slog.Warn("push: load mention names", "err", err)
		return nil
	}
	return out
}

// labels maps the lower-cased usernames to what a push in locale shows.
func (m mentionedPeople) labels(locale string) map[string]string {
	out := make(map[string]string, len(m))
	for _, p := range m {
		out[p.Username] = p.Name
		if p.Guest {
			out[p.Username] = personName(locale, p.Name, true)
		}
	}
	return out
}
