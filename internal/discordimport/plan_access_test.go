package discordimport

import (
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
	dView    = 1 << 10
	dConnect = 1 << 20
)

func num(n int) flexNum { return flexNum(strconv.Itoa(n)) }

func roleOverwrite(role, allow, deny int) SrcOverwrite {
	return SrcOverwrite{ID: num(role), Type: []byte("0"), Allow: num(allow), Deny: num(deny)}
}

// verified is a server whose @everyone may do nothing: role 1 "Verified" views
// and joins server-wide, role 2 "Staff" only where a channel allows it.
func verified(chans ...SrcChan) *Template {
	return &Template{Guild: Guild{Channels: chans, Roles: []SrcRole{
		{ID: "0", Name: "@everyone", Permissions: "0"},
		{ID: "1", Name: "Verified", Permissions: num(dView | dConnect), Position: 1},
		{ID: "2", Name: "Staff", Permissions: "0", Position: 2},
	}}}
}

func planOf(tpl *Template) *Plan { return BuildPlan(tpl, Inputs{Grantable: grantable(perm.All)}) }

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
	tpl.Guild.Roles[0].Permissions = num(dView)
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
// has no say there. Administrators are left out: that permission is not imported.
func discordLets(g Guild, c SrcChan, member map[string]bool, bit uint64) bool {
	has := false
	for _, r := range g.Roles {
		if r.ID == "0" || member[string(r.ID)] {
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

// Whatever the roles and overwrites are, nobody gets into an imported channel
// who does not get into it at Discord.
func TestNoImportedChannelIsMoreOpenThanAtDiscord(t *testing.T) {
	rnd := rand.New(rand.NewPCG(1, 2))
	bits := func() int { return rnd.IntN(2)*dView | rnd.IntN(2)*dConnect }
	overwrites := func() (out []SrcOverwrite) {
		for role := range 4 {
			if rnd.IntN(2) == 0 {
				allow := bits()
				out = append(out, roleOverwrite(role, allow, bits()&^allow))
			}
		}
		return out
	}
	for range 3000 {
		tpl := &Template{Guild: Guild{
			Roles: []SrcRole{{ID: "0", Name: "@everyone", Permissions: num(bits())}, {ID: "1", Name: "a", Permissions: num(bits())},
				{ID: "2", Name: "b", Permissions: num(bits())}, {ID: "3", Name: "c", Permissions: num(bits())}},
			Channels: []SrcChan{{ID: "20", Type: typeCategory, Name: "cat", Overwrite: overwrites()},
				{ID: "10", Type: typeVoice, Name: "in", ParentID: "20", Overwrite: overwrites()}, {ID: "11", Type: typeVoice, Name: "out", Overwrite: overwrites()}},
		}}
		member := map[string]bool{"1": rnd.IntN(2) == 0, "2": rnd.IntN(2) == 0, "3": rnd.IntN(2) == 0}
		snap, who, chans := imported(planOf(tpl), member)
		for _, c := range tpl.Guild.Channels[1:] {
			got := snap.Channel(who, chans[string(c.ID)])
			view := discordLets(tpl.Guild, c, member, dView)
			join := view && discordLets(tpl.Guild, c, member, dConnect)
			if got.Has(perm.ViewChannel) && !view || got.Has(perm.Connect) && !join {
				t.Fatalf("channel %s of %+v is open for %v: view %v, join %v at Discord; here %v", c.Name, tpl.Guild, member, view, join, keys(got))
			}
		}
	}
}
