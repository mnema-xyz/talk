package wire

import (
	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/events"
)

// UserDisabled is the short form of user_update: an account was disabled
// (banned, deactivated, deleted) or enabled again. The long form, a changed
// public profile, is auth.UserUpdate.
type UserDisabled struct {
	Disabled bool      `json:"disabled"`
	ID       uuid.UUID `json:"id" format:"uuid"`
}

func (UserDisabled) EventName() string { return events.UserUpdate }

// MemberStatsChanged says that other activity totals are shown than before: the
// community's switch changed, or a member hid theirs or shows them again.
// Clients fetch GET /api/members, and a profile they show, again. It names
// nobody on purpose (member_stats_changed).
type MemberStatsChanged struct{ signal }

func (MemberStatsChanged) EventName() string { return events.MemberStatsChanged }

// SystemNoticesChanged tells a member's own sessions to fetch what the server
// told them again: a notice arrived or was read (system_notices_changed).
type SystemNoticesChanged struct{ signal }

func (SystemNoticesChanged) EventName() string { return events.SystemNoticesChanged }
