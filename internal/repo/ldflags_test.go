package repo

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// -X names a variable by its full import path. A path that is not the module's
// is not an error: the linker sets nothing and the binary reports the version
// "dev". So every place that builds the binary names the module's own path.
func TestVersionLdflagsNameTheModulePath(t *testing.T) {
	root := repoRoot(t)
	mod, err := os.ReadFile(filepath.Join(root, "go.mod"))
	if err != nil {
		t.Fatal(err)
	}
	module := ""
	for _, line := range strings.Split(string(mod), "\n") {
		if rest, ok := strings.CutPrefix(line, "module "); ok {
			module = strings.TrimSpace(rest)
			break
		}
	}
	if module == "" {
		t.Fatal("go.mod has no module line")
	}
	want := module + "/internal/version"
	// The Makefile names the package once (VERSION_PKG); the others spell the variable out.
	ref := regexp.MustCompile(`(?m)(\S+)/internal/version(?:\.(?:Version|Revision)\b|\s*$)`)
	found := 0
	for _, dir := range []string{"Dockerfile", "Makefile", "scripts", ".github"} {
		err := filepath.WalkDir(filepath.Join(root, dir), func(path string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return err
			}
			data, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			for _, m := range ref.FindAllStringSubmatch(string(data), -1) {
				found++
				got := strings.TrimLeft(m[1], `-X="'`) + "/internal/version"
				if got != want {
					t.Errorf("%s sets %s.%s, but the version package is %s: the binary would report \"dev\"", path, got, "Version", want)
				}
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	if found == 0 {
		t.Fatal("no build step sets the version: the check looks in the wrong places")
	}
}
