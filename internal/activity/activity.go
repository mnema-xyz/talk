// Package activity decides who may see a member's activity totals: the time
// in Talks and the number of messages. Every answer and event that carries
// them asks here.
package activity

import (
	"context"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/db"
)

// Totals is what the server knows about a member's activity: the public totals
// and the two switches that decide who may see them (migration 0115). It is
// never written to JSON itself: Show is the one way from here into an answer,
// so a new path that forgets to ask shows nothing.
type Totals struct {
	// VoiceSeconds is the time in Talks everyone can see (migration 0099),
	// MessageCount the maintained message counter, which leaves out direct
	// messages and the chat of their calls (migrations 0050, 0098).
	VoiceSeconds, MessageCount int64
	// Enabled is the community's switch, Hidden the member's own.
	Enabled, Hidden bool
}

// SQLFor selects Totals from the users table under the given
// alias prefix ("u." or ""), in the order of Totals.Targets.
func SQLFor(prefix string) string {
	return prefix + `public_voice_seconds, ` + prefix + `message_count, ` +
		`(SELECT activity_stats_enabled FROM instance_settings), ` + prefix + `activity_hidden`
}

// Targets are the scan targets of SQLFor.
func (t *Totals) Targets() []any {
	return []any{&t.VoiceSeconds, &t.MessageCount, &t.Enabled, &t.Hidden}
}

// VisibleTo reports whether viewer may see the totals of member: the community
// shows them, and they are the viewer's own or not hidden. No role changes
// that, not even the Owner's.
func (t Totals) VisibleTo(viewer, member uuid.UUID) bool {
	return t.Enabled && (!t.Hidden || viewer == member)
}

// Show puts the totals into u if viewer may see them and leaves them 0
// otherwise. A 0 is not written to the answer, so a member who hides their
// totals and one who has none yet get the same answer. unseen is how many of
// the messages are in channels the viewer cannot see: the total must not
// reveal activity there.
func Show(u *auth.User, t Totals, viewer uuid.UUID, unseen int64) {
	u.VoiceSeconds, u.MessageCount = 0, 0
	if t.VisibleTo(viewer, u.ID) {
		u.VoiceSeconds, u.MessageCount = t.VoiceSeconds, max(t.MessageCount-unseen, 0)
	}
}

// Load reads a member's totals and who may see them.
func Load(ctx context.Context, p db.Querier, id uuid.UUID) (Totals, error) {
	var t Totals
	err := p.QueryRow(ctx, `SELECT `+SQLFor("")+` FROM users WHERE id = $1`, id).Scan(t.Targets()...)
	return t, err
}

// Hidden reports whether the member keeps their totals from others.
func Hidden(ctx context.Context, p db.Querier, id uuid.UUID) (bool, error) {
	var hidden bool
	err := p.QueryRow(ctx, `SELECT activity_hidden FROM users WHERE id = $1`, id).Scan(&hidden)
	return hidden, err
}

// SetHidden stores the member's own switch and reports whether that
// changed anything.
func SetHidden(ctx context.Context, p db.Querier, id uuid.UUID, hidden bool) (changed bool, err error) {
	tag, err := p.Exec(ctx, `UPDATE users SET activity_hidden = $2 WHERE id = $1 AND activity_hidden <> $2`, id, hidden)
	return tag.RowsAffected() > 0, err
}
