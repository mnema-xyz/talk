package messages

import "testing"

func TestEmbedLinkRejectsDeceptiveAuthority(t *testing.T) {
	for _, bad := range []string{
		"https://github.com@evil.example/",
		"https://user:pw@evil.example/",
		"https://evil.example\u202e/x",
		"https://evil\u200b.example/",
		"https://evil%E2%80%8B.example/",
		"https://github.com%40evil.example/",
		"https://github.com\\@evil.example/",
	} {
		if got, err := embedLink("url", bad); err == nil {
			t.Errorf("embedLink(%q) accepted as %q", bad, got)
		}
	}
	for _, ok := range []string{
		"https://ci.example/run/42",
		"http://example.com:8080/a?b=c@d#e@f",
		"https://example.com/path@x/%E2%80%8B",
	} {
		if _, err := embedLink("url", ok); err != nil {
			t.Errorf("embedLink(%q) rejected: %v", ok, err)
		}
	}
}
