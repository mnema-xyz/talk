package push

import (
	"context"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/mnema-xyz/talk/v4/internal/mention"
)

// brokenQuerier fails every query.
type brokenQuerier struct{}

func (brokenQuerier) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("down")
}
func (brokenQuerier) QueryRow(context.Context, string, ...any) pgx.Row { return nil }
func (brokenQuerier) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return nil, errors.New("down")
}

func TestMentionedNamesLeaveTheUsernameWhenNothingCanBeRead(t *testing.T) {
	if got := mentionedNames(context.Background(), brokenQuerier{}, "hi @carol"); got != nil {
		t.Fatalf("labels after a failed read: %v", got)
	}
	// Without a mention the database is not asked at all.
	if got := mentionedNames(context.Background(), brokenQuerier{}, "no mention here"); got != nil {
		t.Fatalf("labels without a mention: %v", got)
	}
}

func TestAMentionedGuestIsNamedAsOneInThePushsLanguage(t *testing.T) {
	people := mentionedPeople{{Username: "guest-1a2b", Name: "Max", Guest: true}, {Username: "anna", Name: "Anna"}}
	for locale, want := range map[string]string{"de": "@Max (Gast) and @Anna", "en": "@Max (guest) and @Anna"} {
		if got := mention.Rewrite("@guest-1a2b and @anna", people.labels(locale)); got != want {
			t.Errorf("%s: %q, want %q", locale, got, want)
		}
	}
}
