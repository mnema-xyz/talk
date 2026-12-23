package memberadmin

import (
	"context"
	"errors"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/mnema-xyz/talk/v3/internal/auth"
	"github.com/mnema-xyz/talk/v3/internal/auth/authn"
	"github.com/mnema-xyz/talk/v3/internal/perm/permtest"
)

// talkRow answers the dm_id lookup: a public Talk, a call Talk, or an error.
type talkRow struct {
	public bool
	err    error
}

func (r talkRow) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	*dest[0].(*bool) = r.public
	return nil
}

type talkQuerier struct{ row talkRow }

func (q talkQuerier) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("unexpected Exec")
}

func (q talkQuerier) QueryRow(context.Context, string, ...any) pgx.Row { return q.row }

func (q talkQuerier) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return nil, errors.New("unexpected Query")
}

// A removal is audited only from a Talk that exists and is no conversation's:
// a call Talk deleted in the meantime (its row gone) may have been a
// conversation's, and a failed lookup may hide one (H-L6-03, doc/talks.md).
func TestOnlyAPublicTalkThatExistsIsAudited(t *testing.T) {
	for name, tc := range map[string]struct {
		row  talkRow
		want bool
	}{
		"public Talk":      {talkRow{public: true}, true},
		"call Talk":        {talkRow{public: false}, false},
		"Talk gone":        {talkRow{err: pgx.ErrNoRows}, false},
		"lookup failed":    {talkRow{err: errors.New("down")}, false},
		"context canceled": {talkRow{err: context.Canceled}, false},
	} {
		if got := auditableTalk(context.Background(), talkQuerier{tc.row}, uuid.New()); got != tc.want {
			t.Errorf("%s: audited %v, want %v", name, got, tc.want)
		}
	}
}

// seats is the live state of a member who sits in some Talks.
type seats struct {
	auth.LiveControl
	in, left []uuid.UUID
}

func (s *seats) VoiceChannels(uuid.UUID) []uuid.UUID { return s.in }

func (s *seats) KickFromChannel(_, talk uuid.UUID) { s.left = append(s.left, talk) }

// A Talk opened after the state was read may be a conversation's call, which
// is out of reach even for the Owner.
func TestARemovalSkipsATalkNewerThanTheState(t *testing.T) {
	f := permtest.NewFixture()
	owner := &auth.User{ID: uuid.New()}
	f.Owner(owner.ID)
	known, newer := f.Channel(f.Category()), uuid.New()
	live := &seats{in: []uuid.UUID{newer, known}}
	r := httptest.NewRequest("POST", "/", nil)
	r = r.WithContext(auth.WithUser(r.Context(), owner))
	if !(&API{Handler: &authn.Handler{Live: live}}).kickUserFromVoice(r, f.Snapshot(), uuid.New(), uuid.Nil) || !slices.Equal(live.left, []uuid.UUID{known}) {
		t.Fatalf("removed from %v, want only %v", live.left, known)
	}
}
