package wiki

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func TestQueryFormsCapsLength(t *testing.T) {
	long := strings.Repeat("é", 60000)
	for _, f := range queryForms(long) {
		if n := utf8.RuneCountInString(f); n > MaxSearchRunes {
			t.Fatalf("form has %d runes, want at most %d", n, MaxSearchRunes)
		}
	}
	if got := queryForms("  hello "); len(got) != 1 || got[0] != "hello" {
		t.Fatalf("short query changed: %q", got)
	}
}
