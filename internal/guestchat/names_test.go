package guestchat

import (
	"testing"

	"github.com/mnema-xyz/talk/v4/internal/perm"
)

func TestTextsNameOnlyPeopleTheGuestSees(t *testing.T) {
	n := names{seen: map[string]string{"anna": "Anna B."}, roles: roleNames([]perm.Role{
		{Name: "Game"}, {Name: "Game Masters"}, {Name: "a+b"}, {Name: "Max"}, {Name: "max"}, {Name: "Café"}, {Name: "Café X"}, {Name: "@everyone", Everyone: true},
	})}
	for text, want := range map[string]string{
		"no names here":                 "no names here",
		"@anna, @ANNA. and @Anna-":      "@Anna B., @Anna B.. and @Anna B.-",
		"@bob and (@bob)":               "@member and (@member)",
		"@all @here":                    "@all @here",
		"@game masters, @Game, @a+b":    "@member, @member, @member",
		"mail me: anna@example.com":     "mail me: anna@example.com",
		"@Game Masters and @bob@anna":   "@member and @member@anna",
		"<:cat:7b0a7c1e-0000> @someone": "<:cat:7b0a7c1e-0000> @member",
		"@maxine_secret and @max":       "@member and @member",
		"bob@maxmail.example":           "bob@maxmail.example",
		"@Café Xaver":                   "@member Xaver",
		"@Game Masterson":               "@member Masterson",
	} {
		if got := n.hide(text); got != want {
			t.Errorf("%q becomes %q, want %q", text, got, want)
		}
	}
	if got := (names{}).hide("@bob"); got != "@member" {
		t.Errorf("without roles: %q", got)
	}
}

func TestATextOfAGuestStaysAsTyped(t *testing.T) {
	p := &page{names: names{seen: map[string]string{"anna": "Anna"}}}
	const text = "@anna @bob @nobody"
	if got := p.text(true, text); got != text {
		t.Errorf("a guest's text became %q", got)
	}
	if got := p.text(false, text); got != "@Anna @member @member" {
		t.Errorf("a member's text became %q", got)
	}
}
