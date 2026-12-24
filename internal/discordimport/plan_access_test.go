package discordimport

import (
	"fmt"
	"maps"
	"math/rand/v2"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/mnema-xyz/talk/v3/internal/perm"
)

const (
	dAdministrator = 1 << 3
	dView          = 1 << 10
	dSend          = 1 << 11
	dConnect       = 1 << 20
)

func num(n int) flexNum { return flexNum(strconv.Itoa(n)) }

func roleOverwrite(role, allow, deny int) SrcOverwrite {
	return SrcOverwrite{ID: num(role), Type: []byte("0"), Allow: num(allow), Deny: num(deny)}
}

// verified is a server whose @everyone may only write where it gets in: role 1
// "Verified" views and joins server-wide, role 2 "Staff" only where a channel allows it.
func verified(chans ...SrcChan) *Template {
	return &Template{Guild: Guild{Channels: chans, Roles: []SrcRole{
		{ID: "0", Name: "@everyone", Permissions: num(dSend)},
		{ID: "1", Name: "Verified", Permissions: num(dView | dConnect), Position: 1},
		{ID: "2", Name: "Staff", Permissions: "0", Position: 2},
	}}}
}

func planOf(tpl *Template) *Plan {
	return BuildPlan(tpl, Inputs{Grantable: grantable(perm.All), Everyone: perm.DefaultEveryone})
}

// allowed says who the plan lets into a channel: the names of the roles whose
// overwrite allows bit, and whether @everyone is denied it.
func allowed(ows []PlanOverwrite, bit perm.Set) (roles string, everyoneDenied bool) {
	var names []string
	for _, o := range ows {
		switch {
		case o.Everyone:
			everyoneDenied = o.Deny.Has(bit) && slices.Contains(o.DenyKeys, keys(bit)[0])
		case o.Allow.Has(bit) && slices.Contains(o.AllowKeys, keys(bit)[0]):
			names = append(names, o.RoleName)
		}
	}
	slices.Sort(names)
	return strings.Join(names, " "), everyoneDenied
}

func noteCodes(c PlanChannel) string {
	var out []string
	for _, h := range c.NoteHints {
		out = append(out, h.Code)
	}
	return strings.Join(out, " ")
}

func TestAChannelDiscordHidesByDefaultIsImportedClosed(t *testing.T) {
	staff := roleOverwrite(2, dView, 0)
	for name, tc := range map[string]struct {
		channel SrcChan
		roles   string
		closed  bool
		notes   string
	}{
		"opened for one role":       {SrcChan{Overwrite: []SrcOverwrite{staff}}, "Staff Verified", true, NoteHiddenFromEveryone},
		"no overwrite":              {SrcChan{}, "Verified", true, NoteHiddenFromEveryone},
		"opened for everyone":       {SrcChan{Overwrite: []SrcOverwrite{roleOverwrite(0, dView, 0)}}, "", false, ""},
		"hidden on the channel":     {SrcChan{Overwrite: []SrcOverwrite{roleOverwrite(0, 0, dView), staff}}, "Staff", true, ""},
		"another role is shut out":  {SrcChan{Overwrite: []SrcOverwrite{roleOverwrite(2, 0, dView)}}, "", true, NoteHiddenFromEveryone + " " + NoteRolesLeftOut},
		"the role itself is denied": {SrcChan{Overwrite: []SrcOverwrite{roleOverwrite(1, 0, dView), staff}}, "Staff", true, NoteHiddenFromEveryone},
	} {
		tc.channel.ID, tc.channel.Name = "10", "room"
		c := planOf(verified(tc.channel)).Channels[0]
		roles, closed := allowed(c.Overwrites, perm.ViewChannel)
		if roles != tc.roles || closed != tc.closed || c.Private != tc.closed || noteCodes(c) != tc.notes {
			t.Errorf("%s: roles %q, closed %v, private %v, notes %q; want %q, %v, %q", name, roles, closed, c.Private, noteCodes(c), tc.roles, tc.closed, tc.notes)
		}
	}
}

func TestATalkDiscordLetsOnlySomeRolesJoinIsImportedClosed(t *testing.T) {
	tpl := verified(SrcChan{ID: "10", Type: typeVoice, Name: "Staff Talk", Overwrite: []SrcOverwrite{roleOverwrite(2, dConnect, 0)}},
		SrcChan{ID: "11", Name: "chat"})
	tpl.Guild.Roles[0].Permissions = num(dView | dSend)
	p := planOf(tpl)
	chat, talk := p.Channels[0], p.Channels[1]
	roles, closed := allowed(talk.Overwrites, perm.Connect)
	if roles != "Staff Verified" || !closed || talk.Private || noteCodes(talk) != NoteJoinClosedToEveryone {
		t.Errorf("Talk: %q %v %v %q", roles, closed, talk.Private, noteCodes(talk))
	}
	if len(chat.Overwrites) != 0 || len(chat.Notes) != 0 {
		t.Errorf("a text channel everybody sees stays as it is: %+v", chat)
	}
}

func TestACategoryDiscordHidesByDefaultIsImportedClosed(t *testing.T) {
	p := planOf(verified(SrcChan{ID: "20", Type: typeCategory, Name: "Staff", Overwrite: []SrcOverwrite{roleOverwrite(2, dView, 0)}}))
	if roles, closed := allowed(p.Categories[0].Overwrites, perm.ViewChannel); roles != "Staff Verified" || !closed {
		t.Errorf("category: %q, closed %v", roles, closed)
	}
}

func TestRolesAreLeftOutRatherThanOverTheOverwriteLimit(t *testing.T) {
	tpl := verified(SrcChan{ID: "10", Name: "room"})
	for i := range perm.MaxOverwrites {
		tpl.Guild.Roles = append(tpl.Guild.Roles, SrcRole{ID: num(100 + i), Name: "Level " + strconv.Itoa(i), Permissions: num(dView), Position: 3 + i})
	}
	c := planOf(tpl).Channels[0]
	if len(c.Overwrites) != 1 || !c.Private || !strings.Contains(c.Notes[1], "Verified, Level 0, Level 1, Level 2, Level 3, …:") {
		t.Errorf("%d overwrites, private %v, notes %q", len(c.Overwrites), c.Private, c.Notes)
	}
}

func TestAMappedRoleIsLetInUnderItsNewName(t *testing.T) {
	to := RoleChoice{ID: uuid.New(), Name: "Members"}
	p := BuildPlan(verified(SrcChan{ID: "10", Name: "room"}), Inputs{Grantable: grantable(perm.All), RoleMap: map[string]RoleChoice{"1": to}})
	ows := p.Channels[0].Overwrites
	if len(ows) != 2 || ows[1].MappedRoleID == nil || *ows[1].MappedRoleID != to.ID || ows[1].RoleName != "Members" || ows[1].Allow != perm.ViewChannel {
		t.Errorf("overwrites = %+v", ows)
	}
}

// discordLets is Discord's own rule for one member and one channel; a category
// has no say there.
func discordLets(g Guild, c SrcChan, member map[string]bool, bit uint64) bool {
	has := false
	for _, r := range g.Roles {
		if r.ID == "0" || member[string(r.ID)] {
			if r.Permissions.Bits()&dAdministrator != 0 {
				return true
			}
			has = has || r.Permissions.Bits()&bit != 0
		}
	}
	var allow, deny bool
	for _, o := range c.Overwrite {
		a, d := o.Allow.Bits()&bit != 0, o.Deny.Bits()&bit != 0
		if o.ID == "0" {
			has = has && !d || a
		} else if member[string(o.ID)] {
			allow, deny = allow || a, deny || d
		}
	}
	return has && !deny || allow
}

// imported is the community after the import of p, with one member who holds
// the given roles.
func imported(p *Plan, member map[string]bool) (*perm.Snapshot, perm.Subject, map[string]uuid.UUID) {
	st := perm.State{EveryoneID: uuid.New(), Everyone: perm.DefaultEveryone, Roles: map[uuid.UUID]perm.Role{}, UserRoles: map[uuid.UUID][]uuid.UUID{},
		ChannelCat: map[uuid.UUID]uuid.UUID{}, Categories: map[uuid.UUID]bool{}, ChannelOv: map[uuid.UUID]perm.Scope{}, CategoryOv: map[uuid.UUID]perm.Scope{}}
	who, roles, cats, chans := perm.Subject{ID: uuid.New()}, map[string]uuid.UUID{}, map[string]uuid.UUID{}, map[string]uuid.UUID{}
	for _, r := range p.Roles {
		roles[r.SourceID] = uuid.New()
		st.Roles[roles[r.SourceID]] = perm.Role{ID: roles[r.SourceID], Name: r.Name, Permissions: r.Permissions}
		if member[r.SourceID] {
			st.UserRoles[who.ID] = append(st.UserRoles[who.ID], roles[r.SourceID])
		}
	}
	scope := func(ows []PlanOverwrite) perm.Scope {
		sc := perm.Scope{Roles: map[uuid.UUID]perm.AllowDeny{}}
		for _, o := range ows {
			id := roles[o.RoleSourceID]
			if o.Everyone {
				id = st.EveryoneID
			}
			sc.Roles[id] = perm.AllowDeny{Allow: o.Allow, Deny: o.Deny}
		}
		return sc
	}
	for _, c := range p.Categories {
		cats[c.SourceID] = uuid.New()
		st.Categories[cats[c.SourceID]], st.CategoryOv[cats[c.SourceID]] = true, scope(c.Overwrites)
	}
	for _, c := range p.Channels {
		chans[c.SourceID] = uuid.New()
		st.ChannelCat[chans[c.SourceID]], st.ChannelOv[chans[c.SourceID]] = cats[c.CategorySourceID], scope(c.Overwrites)
	}
	return perm.NewSnapshot(st, time.Now()), who, chans
}

// randomServer has a category and two Talks, and rights and overwrites of
// @everyone and three roles drawn from the given Discord bits.
func randomServer(rnd *rand.Rand, from []int) *Template {
	draw := func() (bits int) {
		for _, b := range from {
			bits |= rnd.IntN(2) * b
		}
		return bits
	}
	overwrites := func() (out []SrcOverwrite) {
		for role := range 4 {
			if rnd.IntN(2) == 0 {
				allow := draw()
				out = append(out, roleOverwrite(role, allow, draw()&^allow))
			}
		}
		return out
	}
	admin := []int{0, 0, 0, dAdministrator}[rnd.IntN(4)]
	return &Template{Guild: Guild{
		Roles: []SrcRole{{ID: "0", Name: "@everyone", Permissions: num(draw())}, {ID: "1", Name: "a", Permissions: num(draw())},
			{ID: "2", Name: "b", Permissions: num(draw())}, {ID: "3", Name: "c", Permissions: num(draw() | admin)}},
		Channels: []SrcChan{{ID: "20", Type: typeCategory, Name: "cat", Overwrite: overwrites()},
			{ID: "10", Type: typeVoice, Name: "in", ParentID: "20", Overwrite: overwrites()}, {ID: "11", Type: typeVoice, Name: "out", Overwrite: overwrites()}},
	}}
}

// Whatever the roles and overwrites are, nobody gets into an imported channel,
// joins it or writes there who does not at Discord. Every other permission a
// member has here and not at Discord is named in the preview.
func TestWhoGetsInAndWritesIsNeverMoreOpenAndTheRestIsNamed(t *testing.T) {
	bits := map[perm.Set]int{perm.ViewChannel: dView, perm.Connect: dConnect, perm.SendMessages: dSend, perm.AttachFiles: 1 << 15,
		perm.AddReactions: 1 << 6, perm.MentionEveryone: 1 << 17, perm.Speak: 1 << 21, perm.Video: 1 << 9}
	from := slices.Sorted(maps.Values(bits))
	rnd := rand.New(rand.NewPCG(1, 2))
	for range 3000 {
		tpl := randomServer(rnd, from)
		member := map[string]bool{"1": rnd.IntN(2) == 0, "2": rnd.IntN(2) == 0, "3": rnd.IntN(2) == 0}
		plan := planOf(tpl)
		snap, who, chans := imported(plan, member)
		for _, c := range tpl.Guild.Channels[1:] {
			got, view := snap.Channel(who, chans[string(c.ID)]), discordLets(tpl.Guild, c, member, dView)
			for p, bit := range bits {
				if !got.Has(p) || view && discordLets(tpl.Guild, c, member, uint64(bit)) {
					continue
				}
				if carriedOver.Has(p) || !slices.Contains(plan.Everyone.NotCarriedOver, keys(p)[0]) {
					t.Fatalf("channel %s of %+v: %v may %v here and not at Discord; named: %v", c.Name, tpl.Guild, member, keys(p), plan.Everyone.NotCarriedOver)
				}
			}
		}
	}
}

// Somebody whom an imported channel keeps out although Discord lets them in
// through one role alone finds that role in a note.
func TestARoleThatLosesAccessIsNamed(t *testing.T) {
	rnd := rand.New(rand.NewPCG(3, 4))
	for range 3000 {
		tpl := randomServer(rnd, []int{dView, dConnect, dSend})
		tpl.Guild.Channels[1].Overwrite, tpl.Guild.Channels[0].Overwrite = nil, nil // a category's own say is not Discord's
		role := tpl.Guild.Roles[1+rnd.IntN(3)]
		member := map[string]bool{string(role.ID): true}
		plan := planOf(tpl)
		snap, who, chans := imported(plan, member)
		for i, c := range tpl.Guild.Channels[1:] {
			got := snap.Channel(who, chans[string(c.ID)])
			var named string
			for _, h := range plan.Channels[i].NoteHints {
				named += fmt.Sprint(h.Params["roles"], " ")
			}
			view := discordLets(tpl.Guild, c, member, dView)
			for p, bit := range map[perm.Set]uint64{perm.ViewChannel: dView, perm.Connect: dConnect, perm.SendMessages: dSend} {
				if view && discordLets(tpl.Guild, c, member, bit) && !got.Has(p) && !strings.Contains(named, role.Name) {
					t.Fatalf("channel %s of %+v: %s loses %v and is not named: %q", c.Name, tpl.Guild, role.Name, keys(p), plan.Channels[i].Notes)
				}
			}
		}
	}
}
