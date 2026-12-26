package repo

import (
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// endsVisit is a statement that writes the end of a guest's visit.
var endsVisit = regexp.MustCompile(`(?is)\bUPDATE\s+guests\b.*\bSET\b.*\bended_at\s*=`)

// TestAGuestsVisitEndsInOnePlace: an open connection of a guest knows only the
// token version, and the permission to become a member has to go with the
// visit, so a statement that only wrote ended_at would leave both behind.
// internal/guest/end.go does all of it; everything that ends a visit calls it.
func TestAGuestsVisitEndsInOnePlace(t *testing.T) {
	root := repoRoot(t)
	var places []string
	for _, dir := range []string{"internal", "cmd"} {
		err := filepath.WalkDir(filepath.Join(root, dir), func(path string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
				return err
			}
			file, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
			if err != nil {
				return err
			}
			for _, sql := range stringsIn(file) {
				if endsVisit.MatchString(sql) {
					rel, _ := filepath.Rel(root, path)
					places = append(places, filepath.ToSlash(rel))
				}
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	if len(places) != 1 || places[0] != "internal/guest/end.go" {
		t.Fatalf("visits are ended in %v, want once in internal/guest/end.go", places)
	}
}
