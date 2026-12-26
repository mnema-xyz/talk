package guest

import (
	"regexp"
	"strings"
	"testing"

	"github.com/google/uuid"
)

// codeForm is the check of the database (guest_links.code, migration 0116).
var codeForm = regexp.MustCompile(`^[A-HJKMNP-Za-hjkmnp-z2-9]{8}$`)

func TestACodeHasTheFormTheDatabaseWants(t *testing.T) {
	used, seen := map[rune]bool{}, map[string]bool{}
	for range 5000 {
		code, err := newCode()
		if err != nil || !codeForm.MatchString(code) || seen[code] {
			t.Fatalf("code %q (seen before: %v): %v", code, seen[code], err)
		}
		seen[code] = true
		for _, r := range code {
			used[r] = true
		}
	}
	if len(used) != len(codeAlphabet) || len(codeAlphabet) != 54 || strings.ContainsAny(codeAlphabet, "0O1IiLlo") {
		t.Fatalf("%d of %d signs are used", len(used), len(codeAlphabet))
	}
}

func TestARequestForALinkIsCompletedOrRefused(t *testing.T) {
	n := func(v int) *int { return &v }
	ch := uuid.New()
	if w, err := (MakeRequest{ChannelID: ch}).resolve(); err != nil || w != (wish{channel: ch, hours: 4, guests: 10}) {
		t.Fatalf("defaults: %+v %v", w, err)
	}
	for _, hours := range []int{1, 4, 24} {
		if w, err := (MakeRequest{ChannelID: ch, Hours: n(hours), MaxGuests: n(1), Ask: true}).resolve(); err != nil || w.hours != hours || w.guests != 1 || !w.ask {
			t.Errorf("%d hours: %+v %v", hours, w, err)
		}
	}
	for name, r := range map[string]MakeRequest{
		"no channel":   {},
		"zero hours":   {ChannelID: ch, Hours: n(0)},
		"two hours":    {ChannelID: ch, Hours: n(2)},
		"a week":       {ChannelID: ch, Hours: n(168)},
		"minus":        {ChannelID: ch, Hours: n(-1)},
		"no guests":    {ChannelID: ch, MaxGuests: n(0)},
		"eleven":       {ChannelID: ch, MaxGuests: n(11)},
		"minus guests": {ChannelID: ch, MaxGuests: n(-1)},
	} {
		if _, err := r.resolve(); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
}
