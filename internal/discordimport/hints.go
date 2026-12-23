package discordimport

// Hint codes: the stable identifiers of every note and skip the plan can
// carry. Clients translate them; the English text stays next to them for
// clients that do not know a code.
const (
	NoteAnnouncementToText = "announcement_to_text"
	NoteStageToTalk        = "stage_to_talk"
	NoteForumToText        = "forum_to_text"
	NoteTopicShortened     = "topic_shortened"
	NoteSlowModeCapped     = "slow_mode_capped"
	NoteAgeRestriction     = "age_restriction_not_imported"
	// The channel is closed because Discord's @everyone lacks the permission
	// server-wide; NoteRolesLeftOut names the roles that could not be let in.
	NoteHiddenFromEveryone   = "hidden_from_everyone"
	NoteJoinClosedToEveryone = "join_closed_to_everyone"
	NoteRolesLeftOut         = "roles_left_out"
	// The same for writing: NoteRolesReadOnly names the roles that could write
	// at Discord and cannot here.
	NoteWriteClosedToEveryone = "write_closed_to_everyone"
	NoteRolesReadOnly         = "roles_read_only"
	// The channel takes something from @everyone at Discord that comes with
	// another permission here; the rights param lists the codes.
	NoteRightsNotCarriedOver = "rights_not_carried_over"

	SkipChannelTypeUnsupported = "channel_type_unsupported"
)

// NoteCodes and SkipCodes list every code the plan can emit.
var (
	NoteCodes = []string{NoteAnnouncementToText, NoteStageToTalk, NoteForumToText, NoteTopicShortened, NoteSlowModeCapped, NoteAgeRestriction,
		NoteHiddenFromEveryone, NoteJoinClosedToEveryone, NoteRolesLeftOut,
		NoteWriteClosedToEveryone, NoteRolesReadOnly, NoteRightsNotCarriedOver}
	SkipCodes = []string{SkipChannelTypeUnsupported}
)

// Hint is a structured note or skip. Params carry raw values (names, counts),
// never translated text.
type Hint struct {
	Code   string         `json:"code"`
	Params map[string]any `json:"params"`
}

func hint(code string, params map[string]any) Hint {
	if params == nil {
		params = map[string]any{}
	}
	return Hint{Code: code, Params: params}
}

// note records a channel note: the structured hint and its English text.
func (pc *PlanChannel) note(code, text string, params map[string]any) {
	pc.Notes = append(pc.Notes, text)
	pc.NoteHints = append(pc.NoteHints, hint(code, params))
}
