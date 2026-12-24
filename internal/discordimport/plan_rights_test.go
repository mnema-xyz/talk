package discordimport

import (
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/mnema-xyz/talk/v3/internal/perm"
)

const (
	dHistory = 1 << 16
	dThreads = 1 << 38
	dAll     = (1<<51 - 1) &^ dAdministrator
)

// readOnly is a server whose @everyone reads and joins everywhere and writes
// nowhere; role 1 "Editors" writes server-wide, role 2 "Muted" has nothing.
func readOnly(chans ...SrcChan) *Template {
	return &Template{Guild: Guild{Channels: chans, Roles: []SrcRole{
		{ID: "0", Name: "@everyone", Permissions: num(dAll &^ dSend)},
		{ID: "1", Name: "Editors", Permissions: num(dSend), Position: 1},
		{ID: "2", Name: "Muted", Permissions: "0", Position: 2},
	}}}
}

func TestAChannelNobodyWritesInByDefaultIsImportedReadOnly(t *testing.T) {
	for name, tc := range map[string]struct {
		channel SrcChan
		writers string
		closed  bool
		notes   string
	}{
		"no overwrite":            {SrcChan{}, "Editors", true, NoteWriteClosedToEveryone},
		"a forum":                 {SrcChan{Type: typeForum}, "Editors", true, NoteForumToText + " " + NoteWriteClosedToEveryone},
		"a Talk":                  {SrcChan{Type: typeVoice}, "Editors", true, NoteWriteClosedToEveryone},
		"everyone writes here":    {SrcChan{Overwrite: []SrcOverwrite{roleOverwrite(0, dSend, 0)}}, "", false, ""},
		"closed on the channel":   {SrcChan{Overwrite: []SrcOverwrite{roleOverwrite(0, 0, dSend)}}, "", true, ""},
		"another role is silent":  {SrcChan{Overwrite: []SrcOverwrite{roleOverwrite(2, 0, dSend)}}, "", true, NoteWriteClosedToEveryone + " " + NoteRolesReadOnly},
		"hidden on the channel":   {SrcChan{Overwrite: []SrcOverwrite{roleOverwrite(0, 0, dView)}}, "Editors", true, ""},
		"opened for another role": {SrcChan{Overwrite: []SrcOverwrite{roleOverwrite(2, dSend, 0)}}, "Editors Muted", true, NoteWriteClosedToEveryone},
	} {
		tc.channel.ID, tc.channel.Name = "10", "news"
		c := planOf(readOnly(tc.channel)).Channels[0]
		if writers, closed := allowed(c.Overwrites, perm.SendMessages); writers != tc.writers || closed != tc.closed || noteCodes(c) != tc.notes {
			t.Errorf("%s: writers %q, closed %v, notes %q; want %q, %v, %q", name, writers, closed, noteCodes(c), tc.writers, tc.closed, tc.notes)
		}
	}
	p := planOf(readOnly(SrcChan{ID: "20", Type: typeCategory, Name: "News"}))
	if writers, closed := allowed(p.Categories[0].Overwrites, perm.SendMessages); writers != "Editors" || !closed {
		t.Errorf("category: writers %q, closed %v", writers, closed)
	}
}

// Roles that were let in to see a channel are let in to write without
// counting twice against the limit of overwrites.
func TestTheSameRolesAreLetInToSeeAndToWrite(t *testing.T) {
	tpl := &Template{Guild: Guild{Channels: []SrcChan{{ID: "10", Name: "room"}}, Roles: []SrcRole{{ID: "0", Name: "@everyone", Permissions: "0"}}}}
	for i := range perm.MaxOverwrites - 1 {
		tpl.Guild.Roles = append(tpl.Guild.Roles, SrcRole{ID: num(100 + i), Name: "Level " + string(num(i)), Permissions: num(dView | dSend), Position: 1 + i})
	}
	c := planOf(tpl).Channels[0]
	writers, _ := allowed(c.Overwrites, perm.SendMessages)
	if len(c.Overwrites) != perm.MaxOverwrites || strings.Count(writers, "Level") != perm.MaxOverwrites-1 || noteCodes(c) != NoteHiddenFromEveryone {
		t.Errorf("%d overwrites, %d writers, notes %q", len(c.Overwrites), strings.Count(writers, "Level"), noteCodes(c))
	}
}

func TestARoleThatIsOnlyAdministratorIsNamedWhereItStaysOut(t *testing.T) {
	for name, tc := range map[string]struct {
		everyone int
		channel  []SrcOverwrite
		mapped   *RoleChoice
		want     string
	}{
		"hidden by default":             {dSend, nil, nil, "Admins"},
		"hidden on the channel":         {dView | dSend, []SrcOverwrite{roleOverwrite(0, 0, dView)}, nil, "Admins"},
		"the role itself is denied":     {dView | dSend, []SrcOverwrite{roleOverwrite(9, 0, dView)}, nil, "Admins"},
		"let in on the channel":         {dSend, []SrcOverwrite{roleOverwrite(9, dView, 0)}, nil, ""},
		"open to everybody":             {dView | dSend, nil, nil, ""},
		"nobody writes":                 {dView, nil, nil, "Admins"},
		"connected to a role":           {dSend, nil, &RoleChoice{ID: uuid.New(), Name: "Team"}, "Team"},
		"connected to an administrator": {dSend, nil, &RoleChoice{ID: uuid.New(), Name: "Team", Administrator: true}, ""},
	} {
		tpl := &Template{Guild: Guild{Channels: []SrcChan{{ID: "10", Name: "staff", Overwrite: tc.channel}}, Roles: []SrcRole{
			{ID: "0", Name: "@everyone", Permissions: num(tc.everyone)}, {ID: "9", Name: "Admins", Permissions: num(dAdministrator), Position: 9}}}}
		in := Inputs{Grantable: grantable(perm.All), Everyone: perm.DefaultEveryone}
		if tc.mapped != nil {
			in.RoleMap = map[string]RoleChoice{"9": *tc.mapped}
		}
		var named []string
		for _, h := range BuildPlan(tpl, in).Channels[0].NoteHints {
			if roles, ok := h.Params["roles"].(string); ok {
				named = append(named, roles)
			}
		}
		if got := strings.Join(named, " "); got != tc.want {
			t.Errorf("%s: named %q, want %q", name, got, tc.want)
		}
	}
}

func TestThePreviewNamesWhatEveryoneMayDoHereAndNotAtDiscord(t *testing.T) {
	named := func(discord int, here perm.Set) string {
		tpl := &Template{Guild: Guild{Roles: []SrcRole{{ID: "0", Name: "@everyone", Permissions: num(discord)}}}}
		return strings.Join(BuildPlan(tpl, Inputs{Everyone: here}).Everyone.NotCarriedOver, " ")
	}
	if got := named(dView|dConnect, perm.DefaultEveryone); got != "attach_files add_reactions mention_everyone speak video "+
		"create_member_invites link_previews read_history voice_activity change_name slash_commands raise_hand start_threads write_in_threads create_polls" {
		t.Errorf("an @everyone that only looks and joins: %q", got)
	}
	for name, tc := range map[string]struct {
		discord int
		here    perm.Set
		want    string
	}{
		"everything at Discord":           {dAll, perm.DefaultEveryone, ""},
		"an administrator at Discord":     {dAdministrator, perm.DefaultEveryone, ""},
		"no threads and no mentions":      {dAll &^ dThreads &^ (1 << 17), perm.DefaultEveryone, "mention_everyone write_in_threads"},
		"members here cannot do it too":   {dAll &^ dThreads &^ (1 << 17), perm.ViewChannel, ""},
		"moderation opened to all here":   {dAll &^ (1 << 13), perm.DefaultEveryone | perm.ManageMessages, "manage_messages"},
		"viewing and writing are carried": {dAll &^ dView &^ dSend &^ dConnect, perm.DefaultEveryone, ""},
	} {
		if got := named(tc.discord, tc.here); got != tc.want {
			t.Errorf("%s: %q, want %q", name, got, tc.want)
		}
	}
}

func TestAChannelNamesWhatItTakesFromEveryoneAtDiscordAndLeavesHere(t *testing.T) {
	for name, tc := range map[string]struct {
		everyone int
		channel  []SrcOverwrite
		category []SrcOverwrite
		want     []string
	}{
		"no threads":                    {dAll, []SrcOverwrite{roleOverwrite(0, 0, dThreads)}, nil, []string{"write_in_threads"}},
		"no history":                    {dAll, []SrcOverwrite{roleOverwrite(0, 0, dHistory|dView)}, nil, []string{"read_history"}},
		"nobody writes at all":          {dAll, []SrcOverwrite{roleOverwrite(0, 0, dThreads|dSend)}, nil, nil},
		"nobody writes in the category": {dAll, []SrcOverwrite{roleOverwrite(0, 0, dThreads)}, []SrcOverwrite{roleOverwrite(0, 0, dSend)}, nil},
		"named for the whole server":    {dAll &^ dThreads, []SrcOverwrite{roleOverwrite(0, 0, dThreads)}, nil, nil},
		"only for another role":         {dAll, []SrcOverwrite{roleOverwrite(1, 0, dThreads)}, nil, nil},
		"a permission that is carried":  {dAll, []SrcOverwrite{roleOverwrite(0, 0, 1<<15)}, nil, nil},
	} {
		tpl := &Template{Guild: Guild{Roles: []SrcRole{{ID: "0", Name: "@everyone", Permissions: num(tc.everyone)}, {ID: "1", Name: "Guests", Permissions: "0"}},
			Channels: []SrcChan{{ID: "20", Type: typeCategory, Name: "cat", Overwrite: tc.category}, {ID: "10", Name: "room", ParentID: "20", Overwrite: tc.channel}}}}
		c := planOf(tpl).Channels[0]
		var got []string
		for i, h := range c.NoteHints {
			if h.Code == NoteRightsNotCarriedOver {
				got = h.Params["rights"].([]string)
				if slices.Contains(tc.want, "write_in_threads") && !strings.HasSuffix(c.Notes[i], ": write in threads") {
					t.Errorf("%s: English text %q", name, c.Notes[i])
				}
			}
		}
		if !slices.Equal(got, tc.want) {
			t.Errorf("%s: %q, want %q", name, got, tc.want)
		}
	}
}
