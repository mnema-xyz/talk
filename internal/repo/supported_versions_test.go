package repo

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// SECURITY.md and the product status promise which versions get security
// fixes. release.yml only releases main, so there is one line: the newest. The
// promise names no version, so no release can make it wrong.
func TestTheDocsPromiseFixesForTheNewestReleaseOnly(t *testing.T) {
	version := regexp.MustCompile(`\b\d+\.\d+(\.(x|y|\d+))?\b`)
	for _, doc := range []struct{ file, from, to string }{
		{"SECURITY.md", "## Supported versions\n", "\n## "},
		{"doc/product-status.md", "**Supported versions.**", "CI upgrades from"},
	} {
		raw, err := os.ReadFile(filepath.Join(repoRoot(t), doc.file))
		if err != nil {
			t.Fatal(err)
		}
		_, rest, found := strings.Cut(string(raw), doc.from)
		promise, _, ended := strings.Cut(rest, doc.to)
		if !found || !ended {
			t.Errorf("%s: no text between %q and %q", doc.file, doc.from, doc.to)
			continue
		}
		promise = strings.Join(strings.Fields(promise), " ")
		if !strings.Contains(promise, "Only the newest release gets security fixes") {
			t.Errorf("%s does not say that only the newest release gets security fixes: %s", doc.file, promise)
		}
		if strings.Contains(promise, "90 days") || strings.Contains(promise, "previous minor") {
			t.Errorf("%s still promises fixes for an older line: %s", doc.file, promise)
		}
		if v := version.FindString(promise); v != "" {
			t.Errorf("%s names version %s, which the next release makes wrong", doc.file, v)
		}
	}
}
