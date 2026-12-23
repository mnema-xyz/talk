package repo

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// A published finding is complete: it was written with blanks for the release
// and the pull request, and a blank that stays would be public.
var findingPlaceholder = regexp.MustCompile(`\b(TODO|TBD|FIXME|XXX)\b|\b(VERSION|[A-Z][A-Z0-9]*_RESULT)\b|\bby PR\b|\b(complete|replace) (this|with|from|VERSION)\b|<(version|pr|number|release)>`)

func TestPublishedFindingsHaveNoPlaceholders(t *testing.T) {
	root := filepath.Join(repoRoot(t), "doc", "security", "findings")
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || filepath.Ext(path) != ".md" {
			return err
		}
		data, err := os.ReadFile(path) //nolint:gosec // a path below the repository's own doc folder
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(root, path)
		for i, line := range strings.Split(string(data), "\n") {
			if m := findingPlaceholder.FindString(line); m != "" {
				t.Errorf("doc/security/findings/%s:%d: %q looks like a placeholder that was not filled in", filepath.ToSlash(rel), i+1, m)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestFindingPlaceholdersAreRecognised(t *testing.T) {
	for _, text := range []string{"fixed in VERSION by PR.", "(complete this line)", "replace this paragraph", "TABLE_RESULT", "fixed in <version>", "TODO later"} {
		if !findingPlaceholder.MatchString(text) {
			t.Errorf("%q is not recognised as a placeholder", text)
		}
	}
	for _, text := range []string{"fixed in 3.3.34; the pull request is named in the changelog", "the pull request is complete", "reported in release 3.3.31"} {
		if findingPlaceholder.MatchString(text) {
			t.Errorf("%q is taken for a placeholder", text)
		}
	}
}
