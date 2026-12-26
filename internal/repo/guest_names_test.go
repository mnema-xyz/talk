package repo

import (
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

// personNames are the fields that carry a person's name, each with the field
// beside it that says the person is a guest.
var personNames = map[string]string{
	"username":        "is_guest",
	"display_name":    "is_guest",
	"author":          "author_is_guest",
	"actor_name":      "actor_is_guest",
	"target_name":     "target_is_guest",
	"author_name":     "author_is_guest",
	"uploader_name":   "uploader_is_guest",
	"created_by_name": "created_by_is_guest",
	"banned_by":       "banned_by_is_guest",
	"link_owner_name": "link_owner_is_guest",
	"allowed_by_name": "allowed_by_is_guest",
}

// otherNames are fields that look like names and hold no person's.
var otherNames = []string{
	"bot_name", "channel_name", "community_name", "filename", "name", "operator_name",
	"original_filename", "role_name", "server_name", "site_name", "source_name",
	"talk_name", "template_name",
	// Ids, or objects with names of their own, which are read like any other.
	"added_by", "created_by", "pinned_by", "resolved_by", "taken_in_by", "updated_by", "url_set_by",
	// Whether, not who.
	"same_name",
}

// looksLikeAName finds the fields that have to be in one of the two lists.
var looksLikeAName = regexp.MustCompile(`(?i)(name|author|_by)$`)

const (
	member    = "a member: guests are refused the route that would put them here"
	fromInput = "what the caller sends, not a person the server names"
	botOnly   = "a bot account"
)

// namesWithoutAMark are the places where no guest can be named: the type and
// the field, with the reason. An entry that no longer matches fails the test.
var namesWithoutAMark = map[string]string{
	"chat.ForwardQuote author":                               "a UserRef, which carries its own is_guest",
	"guestchat.Message author":                               "an Author, which carries its own is_guest",
	"guestchat.Quote author":                                 "an Author, which carries its own is_guest",
	"auth.Ban banned_by":                                     member,
	"auth.Invite created_by_name":                            member,
	"auth.LoginRequest username":                             fromInput,
	"auth.RegisterRequest display_name":                      fromInput,
	"auth.RegisterRequest username":                          fromInput,
	"auth.TakenInBy display_name":                            "a member: a guest takes nobody in",
	"auth.UpdateProfileRequest display_name":                 fromInput,
	"bot.Self username":                                      botOnly,
	"chat.BotMember display_name":                            "guests are in no member list and no GUILD_MEMBER_ADD",
	"chat.BotMember username":                                "guests are in no member list and no GUILD_MEMBER_ADD",
	"chat.DMMember display_name":                             "a guest is in no conversation",
	"chat.DMMember username":                                 "a guest is in no conversation",
	"communityevents.UserRef display_name":                   member,
	"communityevents.UserRef username":                       member,
	"discordimport.Detail created_by_name":                   member,
	"discordimport.Record created_by_name":                   member,
	"guest.ChannelGuest link_owner_name":                     "a member: guests make no links",
	"guest.Membership allowed_by_name":                       "a member: a guest takes nobody in",
	"guest.Membership link_owner_name":                       "a member: guests make no links",
	"guest.SignupRequest username":                           fromInput,
	"media.DashboardItem uploader_name":                      "guests upload no files",
	"moderation.Note author_name":                            member,
	"server.IceServer username":                              "a relay credential",
	"sysnotice.Notice actor_name":                            member,
	"webhook.ExecutePayload username":                        fromInput,
	"wiki.UserRef display_name":                              member,
	"wiki.UserRef username":                                  member,
	"event:communityevents.CommentNoticePayload author_name": member,
	"event:messages.PinsChanged actor_name":                  member,
	"event:wire.PinRemoved actor_name":                       member,
}

// TestEveryPayloadWithAPersonsNameSaysWhetherTheyAreAGuest walks the REST
// document and the event shapes. A guest's name is one they chose a minute
// ago, so whoever draws it needs the mark beside it: a new payload with a name
// carries it, or says here why no guest can be in it.
func TestEveryPayloadWithAPersonsNameSaysWhetherTheyAreAGuest(t *testing.T) {
	root := repoRoot(t)
	objects := map[string][]string{}
	for name, schema := range readAPIDocument[openAPIDocument](t, root, "openapi.json").Components.Schemas {
		collectObjects(name, schema, objects)
	}
	for _, shapes := range readAPIDocument[eventDocument](t, root, "events.json").Events {
		for _, shape := range shapes {
			collectObjects("event:"+shape.Go, shape.Type, objects)
		}
	}
	if len(objects) < 100 {
		t.Fatalf("only %d objects found: the walk is broken", len(objects))
	}
	for _, problem := range unmarkedNames(objects, namesWithoutAMark) {
		t.Error(problem)
	}
}

type openAPIDocument struct {
	Components struct {
		Schemas map[string]any `json:"schemas"`
	} `json:"components"`
}

type eventDocument struct {
	Events map[string][]struct {
		Go   string `json:"go"`
		Type any    `json:"type"`
	} `json:"events"`
}

func readAPIDocument[T any](t *testing.T, root, name string) T {
	t.Helper()
	var doc T
	raw, err := os.ReadFile(filepath.Join(root, "api", name))
	if err == nil {
		err = json.Unmarshal(raw, &doc)
	}
	if err != nil {
		t.Fatal(err)
	}
	return doc
}

// collectObjects gathers the field names of every object below node, in the
// spelling of OpenAPI ("properties") and of events.json ("fields"). Nested
// objects count under the path to them.
func collectObjects(path string, node any, out map[string][]string) {
	switch n := node.(type) {
	case []any:
		for _, v := range n {
			collectObjects(path, v, out)
		}
	case map[string]any:
		if properties, ok := n["properties"].(map[string]any); ok {
			for field, v := range properties {
				out[path] = append(out[path], field)
				collectObjects(path+"."+field, v, out)
			}
		}
		if fields, ok := n["fields"].([]any); ok {
			for _, f := range fields {
				field, _ := f.(map[string]any)
				name, _ := field["name"].(string)
				out[path] = append(out[path], name)
				collectObjects(path+"."+name, field["type"], out)
			}
		}
		for key, v := range n {
			if key != "properties" && key != "fields" {
				collectObjects(path, v, out)
			}
		}
	}
}

// unmarkedNames lists what is wrong: a name without its mark, a field that
// looks like a name and is in no list, and an exception nothing needs.
func unmarkedNames(objects map[string][]string, excused map[string]string) []string {
	var problems []string
	used := map[string]bool{}
	for _, object := range slices.Sorted(maps.Keys(objects)) {
		fields := objects[object]
		for _, field := range fields {
			mark, person := personNames[field]
			switch {
			case person && field == "author" && slices.Contains(fields, "title"):
				// An embed: its author is an object of a card, not a person.
			case person && !slices.Contains(fields, mark):
				key := object + " " + field
				if used[key] = excused[key] != ""; !used[key] {
					problems = append(problems, fmt.Sprintf("%s: %q names a person, so it needs %q beside it", object, field, mark))
				}
			case !person && looksLikeAName.MatchString(field) && !strings.HasSuffix(field, "_is_guest") && !slices.Contains(otherNames, field):
				problems = append(problems, fmt.Sprintf("%s: %q looks like a name: add it to personNames or otherNames", object, field))
			}
		}
	}
	for key, reason := range excused {
		if reason != "" && !used[key] {
			problems = append(problems, key+": the exception is not needed any more, remove it")
		}
	}
	slices.Sort(problems)
	return problems
}

func TestTheNameSearchFindsWhatItShould(t *testing.T) {
	var document any
	const src = `{
		"a": {"properties": {"display_name": {}, "is_guest": {}}},
		"b": {"properties": {"list": {"items": {"properties": {"username": {}}}}}},
		"c": {"kind": "object", "fields": [{"name": "actor_name", "type": {"kind": "string"}}]},
		"d": {"properties": {"inviter_name": {}, "channel_name": {}}},
		"e": {"properties": {"display_name": {}}}
	}`
	if err := json.Unmarshal([]byte(src), &document); err != nil {
		t.Fatal(err)
	}
	objects := map[string][]string{}
	for name, node := range document.(map[string]any) {
		collectObjects(name, node, objects)
	}
	got := unmarkedNames(objects, map[string]string{"e display_name": "because", "gone username": "because"})
	want := []string{
		`b.list: "username" names a person, so it needs "is_guest" beside it`,
		`c: "actor_name" names a person, so it needs "actor_is_guest" beside it`,
		`d: "inviter_name" looks like a name: add it to personNames or otherNames`,
		"gone username: the exception is not needed any more, remove it",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("found %q, want %q", got, want)
	}
}
