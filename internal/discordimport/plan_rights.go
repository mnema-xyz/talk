package discordimport

import (
	"slices"
	"strings"

	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// carriedOver are the permissions Discord's @everyone lacks server-wide that
// the import takes away on each new channel (closeLikeDiscord).
const carriedOver = perm.ViewChannel | perm.Connect | perm.SendMessages

// right is something a member can do here that Discord has a permission of its
// own for and that comes with another permission here.
type right struct {
	// bit is the bit number at Discord.
	bit int
	// with is the permission it comes with here; 0: every member has it.
	with perm.Set
	// code identifies it for translation, text is the English name.
	code, text string
}

// rightsWithin are the rights no overwrite can carry over one to one.
var rightsWithin = []right{
	{0, perm.CreateMemberInvites, "create_member_invites", "create invites"},
	{14, perm.SendMessages, "link_previews", "show link previews"},
	{16, perm.ViewChannel, "read_history", "read earlier messages"},
	{25, perm.Speak, "voice_activity", "speak without push-to-talk"},
	{26, 0, "change_name", "change their own name"},
	{31, perm.SendMessages, "slash_commands", "use slash commands"},
	{32, perm.Speak, "raise_hand", "raise a hand in a Stage"},
	{35, perm.SendMessages, "start_threads", "start threads"},
	{38, perm.SendMessages, "write_in_threads", "write in threads"},
	{49, perm.SendMessages, "create_polls", "create polls"},
}

// notCarriedOver lists what this community's @everyone may do and Discord's
// could not, apart from what the import carries over: the keys of permissions
// and the codes of rightsWithin.
func (b *builder) notCarriedOver() []string {
	var lacks perm.Set
	for n, d := range discordBits {
		if b.everyoneBits&(1<<n) == 0 {
			lacks |= d.To
		}
	}
	out := keys(b.in.Everyone & lacks &^ carriedOver)
	for _, r := range rightsWithin {
		if b.everyoneBits&(1<<r.bit) == 0 && b.in.Everyone.Has(r.with) {
			out = append(out, r.code)
		}
	}
	return out
}

// noteRights names what the channel takes from @everyone at Discord and leaves
// here because it comes with a permission @everyone keeps on the channel. What
// @everyone lacks server-wide is in notCarriedOver already.
func (b *builder) noteRights(src []SrcOverwrite, cat *PlanCategory, pc *PlanChannel) {
	var denied uint64
	for _, o := range src {
		if o.forRole() && string(o.ID) == b.everyone {
			denied |= o.Deny.Bits() & b.everyoneBits
		}
	}
	if denied == 0 {
		return
	}
	has := b.in.Everyone
	if cat != nil {
		o := overwriteOf(cat.Overwrites, b.everyone, true)
		has = has&^o.Deny | o.Allow
	}
	o := overwriteOf(pc.Overwrites, b.everyone, true)
	has = has&^o.Deny | o.Allow | perm.ViewChannel // whoever is let in, sees all of it
	var codes, texts []string
	for _, r := range rightsWithin {
		if denied&(1<<r.bit) != 0 && has.Has(r.with) {
			codes, texts = append(codes, r.code), append(texts, r.text)
		}
	}
	if len(codes) > 0 {
		pc.note(NoteRightsNotCarriedOver, "not carried over, @everyone may do it here: "+strings.Join(texts, ", "), map[string]any{"rights": slices.Clone(codes)})
	}
}
