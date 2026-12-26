package discordimport

import (
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// maxNamedRoles bounds the role names one note lists.
const maxNamedRoles = 5

// access is what a permission the import carries over (View channels, Connect,
// Send messages) became on one new channel or category.
type access struct {
	// closed: @everyone was denied it here, because it did not have it at Discord.
	closed bool
	// leftOut names the roles that have it at Discord and do not get it here.
	leftOut []string
}

// heldRole is a Discord role and what it holds server-wide. administrator
// means everything at Discord and is not imported.
type heldRole struct {
	id            string
	has           perm.Set
	administrator bool
}

func held(r SrcRole) heldRole {
	m := mapBits(r.Permissions.Bits(), perm.All&^perm.Administrator)
	return heldRole{id: string(r.ID), has: m.Set, administrator: m.AdministratorDropped}
}

// readEveryone keeps what Discord's @everyone may do server-wide.
func (b *builder) readEveryone(r SrcRole) {
	b.everyone, b.everyoneBits = string(r.ID), r.Permissions.Bits()
	m := mapBits(b.everyoneBits, perm.All&^perm.Administrator)
	b.plan.Everyone.PermissionKeys, b.plan.Everyone.Dropped = keys(m.Set), httpx.NonNil(m.Dropped)
	b.everyoneHas = m.Set
	if m.AdministratorDropped {
		b.everyoneBits, b.everyoneHas = ^uint64(0), perm.All
	}
}

// closeLikeDiscord carries over what Discord's @everyone cannot do server-wide.
// Mnema's @everyone keeps its own permissions, so a channel that Discord hides
// without any overwrite would open to every member. It gets a deny for
// @everyone instead, and an allow for the roles that held bit server-wide.
//
// Those roles stay out where another role is denied bit: here an allow beats
// the deny of a member's other role, at Discord a server-wide permission does
// not. The channel is then too closed, never too open.
func (b *builder) closeLikeDiscord(ows []PlanOverwrite, bit perm.Set) ([]PlanOverwrite, access) {
	if own := overwriteOf(ows, b.everyone, true); b.everyoneHas.Has(bit) || (own.Allow | own.Deny).Has(bit) {
		return ows, access{leftOut: b.leftOut(ows, bit, false)} // Discord's own setting for the channel is enough
	}
	denied := slices.ContainsFunc(ows, func(o PlanOverwrite) bool { return o.Deny.Has(bit) })
	ows = grant(ows, PlanOverwrite{RoleSourceID: b.everyone, RoleName: "@everyone", Everyone: true, Deny: bit})
	if !denied {
		opened := slices.Clone(ows)
		for _, r := range b.srcRoles {
			if o, ok := b.target(r.id); ok && r.has.Has(bit) {
				o.Allow = bit
				opened = grant(opened, o)
			}
		}
		if len(opened) <= perm.MaxOverwrites {
			ows = opened
		}
	}
	return ows, access{closed: true, leftOut: b.leftOut(ows, bit, true)}
}

// leftOut names the roles that have bit on the channel at Discord and not
// here: administrators, who ignore every overwrite there and are not imported
// as such, and on a channel the import closed the roles that hold bit
// server-wide and could not be let in.
func (b *builder) leftOut(ows []PlanOverwrite, bit perm.Set, closed bool) (names []string) {
	shut := overwriteOf(ows, b.everyone, true).Deny.Has(bit)
	for _, r := range b.srcRoles {
		o, ok := b.target(r.id)
		if !ok || b.mappedBySrc[r.id].Administrator || !r.administrator && !(closed && r.has.Has(bit)) {
			continue
		}
		own := overwriteOf(ows, r.id, false)
		denied := own.Deny.Has(bit)
		if !own.Allow.Has(bit) && (r.administrator && (shut || denied) || !r.administrator && !denied) {
			names = append(names, o.RoleName)
		}
	}
	return names
}

// overwriteOf is the overwrite of a role, or of @everyone, in ows; empty when there is none.
func overwriteOf(ows []PlanOverwrite, sourceID string, everyone bool) PlanOverwrite {
	for _, o := range ows {
		if o.Everyone == everyone && (everyone || o.RoleSourceID == sourceID) {
			return o
		}
	}
	return PlanOverwrite{}
}

// target is an empty overwrite for a Discord role: for the role planned for
// it, or for the existing role it was mapped onto.
func (b *builder) target(sourceID string) (PlanOverwrite, bool) {
	o := PlanOverwrite{RoleSourceID: sourceID}
	if role := b.roleBySrc[sourceID]; role != nil {
		o.RoleName = role.Name
		return o, true
	}
	if to := b.mappedBySrc[sourceID]; to.ID != uuid.Nil {
		o.RoleName, o.MappedRoleID = to.Name, &to.ID
		return o, true
	}
	return o, false
}

// grant adds what o allows and denies to the overwrite of the same role, or adds o.
func grant(ows []PlanOverwrite, o PlanOverwrite) []PlanOverwrite {
	i := slices.IndexFunc(ows, func(have PlanOverwrite) bool {
		return have.Everyone == o.Everyone && (o.Everyone || have.RoleSourceID == o.RoleSourceID)
	})
	if i < 0 {
		i, ows = len(ows), append(ows, o)
	}
	ows[i].Allow, ows[i].Deny = ows[i].Allow|o.Allow, ows[i].Deny|o.Deny
	ows[i].AllowKeys, ows[i].DenyKeys = keys(ows[i].Allow), keys(ows[i].Deny)
	return ows
}

// admit plans who gets into a channel and who may write there, and notes what
// Discord did not say on the channel itself.
func (b *builder) admit(pc *PlanChannel) {
	var view, join, write access
	pc.Overwrites, view = b.closeLikeDiscord(pc.Overwrites, perm.ViewChannel)
	if view.closed {
		pc.note(NoteHiddenFromEveryone, "hidden from @everyone, as on Discord", nil)
	}
	if pc.Type == "voice" || pc.Type == "stage" {
		pc.Overwrites, join = b.closeLikeDiscord(pc.Overwrites, perm.Connect)
	}
	if join.closed {
		pc.note(NoteJoinClosedToEveryone, "@everyone cannot join, as on Discord", nil)
	}
	pc.Overwrites, write = b.closeLikeDiscord(pc.Overwrites, perm.SendMessages)
	if write.closed && !hidesFromEveryone(pc.Overwrites) {
		pc.note(NoteWriteClosedToEveryone, "@everyone cannot write, as on Discord", nil)
	}
	out := without(join.leftOut, view.leftOut)
	out = append(slices.Clone(view.leftOut), out...)
	if len(out) > 0 {
		names := listed(out)
		pc.note(NoteRolesLeftOut, "stays closed for "+names+": check the permissions of this channel after the import", map[string]any{"roles": names})
	}
	if silent := without(write.leftOut, out); len(silent) > 0 {
		names := listed(silent)
		pc.note(NoteRolesReadOnly, "stays read-only for "+names+": check the permissions of this channel after the import", map[string]any{"roles": names})
	}
}

// without is names less the ones in gone.
func without(names, gone []string) []string {
	return slices.DeleteFunc(slices.Clone(names), func(n string) bool { return slices.Contains(gone, n) })
}

// listed joins the first names for a note.
func listed(names []string) string {
	if len(names) > maxNamedRoles {
		names = append(slices.Clone(names[:maxNamedRoles]), "…")
	}
	return strings.Join(names, ", ")
}
