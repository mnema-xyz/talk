package discordimport

import (
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/mnema-xyz/talk/v3/internal/perm"
)

// maxNamedRoles bounds the role names one note lists.
const maxNamedRoles = 5

// access is what a permission that lets members in (View channels, Connect)
// became on one new channel or category.
type access struct {
	// closed: @everyone was denied it here, because it did not have it at Discord.
	closed bool
	// leftOut names the roles that had it at Discord and do not get it here.
	leftOut []string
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
	if b.everyoneHas.Has(bit) {
		return ows, access{}
	}
	denied := false
	for _, o := range ows {
		if o.Everyone && (o.Allow | o.Deny).Has(bit) {
			return ows, access{} // the channel itself says who gets in
		}
		denied = denied || o.Deny.Has(bit)
	}
	ows = grant(ows, PlanOverwrite{RoleSourceID: b.everyone, RoleName: "@everyone", Everyone: true, Deny: bit})
	var add []PlanOverwrite
	for _, r := range b.srcRoles {
		o, ok := b.target(string(r.ID))
		if !ok || !mapBits(r.Permissions.Bits(), bit).Set.Has(bit) || decides(ows, o.RoleSourceID, bit) {
			continue
		}
		o.Allow = bit
		add = append(add, o)
	}
	if denied || len(ows)+len(add) > perm.MaxOverwrites {
		return ows, access{closed: true, leftOut: roleNames(add)}
	}
	for _, o := range add {
		ows = grant(ows, o)
	}
	return ows, access{closed: true}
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

// decides reports whether the role's overwrite in ows already allows or denies bit.
func decides(ows []PlanOverwrite, sourceID string, bit perm.Set) bool {
	return slices.ContainsFunc(ows, func(o PlanOverwrite) bool {
		return !o.Everyone && o.RoleSourceID == sourceID && (o.Allow | o.Deny).Has(bit)
	})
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

func roleNames(ows []PlanOverwrite) []string {
	names := make([]string, len(ows))
	for i, o := range ows {
		names[i] = o.RoleName
	}
	return names
}

// admit plans who gets into a channel and notes what Discord did not say on
// the channel itself.
func (b *builder) admit(pc *PlanChannel) {
	var view, join access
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
	left := slices.Clone(view.leftOut)
	for _, name := range join.leftOut {
		if !slices.Contains(left, name) {
			left = append(left, name)
		}
	}
	if len(left) == 0 {
		return
	}
	if len(left) > maxNamedRoles {
		left = append(left[:maxNamedRoles], "…")
	}
	names := strings.Join(left, ", ")
	pc.note(NoteRolesLeftOut, "stays closed for "+names+": check the permissions of this channel after the import", map[string]any{"roles": names})
}
