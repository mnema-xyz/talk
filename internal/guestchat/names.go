package guestchat

import (
	"cmp"
	"strings"

	"github.com/mnema-xyz/talk/v4/internal/chat/mentions"
	"github.com/mnema-xyz/talk/v4/internal/mention"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// somebody stands for a person or a role the guest does not see.
const somebody = "member"

// names writes the "@name" in the texts of members for a guest: whom the guest
// sees by the name they are shown under, everybody else and every role as
// "@member". A name that belongs to nobody becomes that too, so the text does
// not tell which names exist.
type names struct {
	seen  map[string]string // sign-in name, lower case: shown name
	roles []string
}

func roleNames(roles []perm.Role) []string {
	var out []string
	for _, r := range roles {
		if !r.Everyone && r.Name != "" {
			out = append(out, r.Name)
		}
	}
	return out
}

func (n names) hide(text string) string {
	if !strings.Contains(text, "@") {
		return text
	}
	return mentions.ReplaceRoles(text, n.roles, "@"+somebody, func(part string) string { return mention.RewriteEach(part, n.label) })
}

func (n names) label(name string) string {
	if name == "all" || name == "here" {
		return ""
	}
	return cmp.Or(n.seen[name], somebody)
}
