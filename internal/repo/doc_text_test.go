package repo

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// lostBeginning finds a paragraph that starts in lower case right after a
// finished sentence or a heading: its first line was cut off in an edit. After
// a code block, a table or a colon a lower-case start is ordinary.
var lostBeginning = regexp.MustCompile(`(?m)^(?:#{1,6} .*|[^|\n]*\.)\n\n([a-z][a-z]* .*)$`)

func TestNoDocParagraphHasLostItsBeginning(t *testing.T) {
	files, err := filepath.Glob(filepath.Join(repoRoot(t), "doc", "*.md"))
	if err != nil || len(files) < 10 {
		t.Fatalf("found %d documents in doc/: %v", len(files), err)
	}
	for _, f := range files {
		for _, m := range lostBeginning.FindAllStringSubmatch(readDoc(t, f), -1) {
			t.Errorf("%s: a paragraph begins in the middle of a sentence: %q", filepath.Base(f), m[1])
		}
	}
}

// Release 3.3.32 still sends includeSubDomains: an owner on it must not read
// that only older versions did.
func TestHSTSNotesCountRelease3_3_32AmongTheVersionsWithTheOldHeader(t *testing.T) {
	for file, heading := range map[string]string{
		"operations.md": "### HSTS and other services on your domain\n",
		"upgrade.md":    "## HSTS no longer covers the subdomains by default\n",
	} {
		_, section, found := strings.Cut(readDoc(t, filepath.Join(repoRoot(t), "doc", file)), heading)
		if !found {
			t.Fatalf("doc/%s has no section %q", file, heading)
		}
		section, _, _ = strings.Cut(section, "\n## ")
		section, _, _ = strings.Cut(section, "\n### ")
		if !strings.Contains(section, "3.3.32") || strings.Contains(section, "3.3.31") {
			t.Errorf("doc/%s does not say that 3.3.32 still sent the old header", file)
		}
	}
}

func readDoc(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}
