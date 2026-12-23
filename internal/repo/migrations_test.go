package repo

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

const migrationsDir = "internal/db/migrations"

// A release refuses to start on a database that has a migration it does not
// ship (internal/db, verifyChecksums). So a migration that reached main stays,
// byte for byte, also when the change that brought it is reverted: without the
// file every server that updated in between would be down.
func TestMigrationsOfMainAreKeptUnchanged(t *testing.T) {
	root := repoRoot(t)
	base := mainBase(t, root)
	changed, err := lostMigrations(root, base)
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range changed {
		t.Errorf("%s: a migration on main is never removed, renamed or changed. To undo one, keep the file and add a new migration (doc/upgrade.md, Rollback)", line)
	}
}

// mainBase is the commit of main this tree builds on. A shallow clone has no
// history to compare with: only the integration test shards of CI (and a
// developer's checkout without origin/main) may skip for that, the job
// backend-checks has the whole history (fetch-depth 0), also for a pull request
// from a fork, whose origin is this repository.
func mainBase(t *testing.T, root string) string {
	t.Helper()
	base, err := comparisonBase(root)
	if err == nil {
		return base
	}
	job := os.Getenv("GITHUB_JOB")
	if job != "" && job != "backend-integration" {
		t.Fatalf("no history of main to compare the migrations with (%v): the checkout of job %s needs fetch-depth 0", err, job)
	}
	t.Skipf("no history of main to compare the migrations with (%v)", err)
	return ""
}

// comparisonBase is the merge base of HEAD and origin/main. On main itself (a
// push after a merge) that is HEAD, which would compare the tree with itself, so
// the parent is used: what main had before the change that is being built.
func comparisonBase(root string) (string, error) {
	shallow, err := git(root, "rev-parse", "--is-shallow-repository")
	if err != nil || shallow != "false" {
		return "", fmt.Errorf("shallow repository: %q, %v", shallow, err)
	}
	base, err := git(root, "merge-base", "HEAD", "origin/main")
	if err != nil {
		return "", fmt.Errorf("merge base with origin/main: %w", err)
	}
	if head, err := git(root, "rev-parse", "HEAD"); err == nil && head == base {
		if base, err = git(root, "rev-parse", "HEAD^1"); err != nil {
			return "", fmt.Errorf("parent of main: %w", err)
		}
	}
	return base, nil
}

// lostMigrations lists the migration files of the commit base that the working
// tree lacks or has with other content, as "D<tab>path" and "M<tab>path".
func lostMigrations(root, base string) ([]string, error) {
	out, err := git(root, "diff", "--name-status", "--no-renames", "--diff-filter=a", base, "--", migrationsDir)
	if err != nil || out == "" {
		return nil, err
	}
	return strings.Split(out, "\n"), nil
}

// git runs in dir and nowhere else: started from a git hook, the environment names the repository of the hook.
func git(dir string, args ...string) (string, error) {
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "core.hooksPath=/dev/null"}, args...)...)
	cmd.Env = slices.DeleteFunc(os.Environ(), func(v string) bool {
		return strings.HasPrefix(v, "GIT_DIR=") || strings.HasPrefix(v, "GIT_WORK_TREE=") || strings.HasPrefix(v, "GIT_INDEX_FILE=")
	})
	out, err := cmd.Output()
	return strings.TrimSpace(string(out)), err
}

func TestLostMigrationsAreFoundAndNewOnesAreNot(t *testing.T) {
	root := t.TempDir()
	path := func(name string) string { return filepath.Join(root, migrationsDir, name) }
	write := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(path(name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	run := func(args ...string) string {
		t.Helper()
		out, err := git(root, args...)
		if err != nil {
			t.Fatalf("git %v: %v", args, err)
		}
		return out
	}
	if err := os.MkdirAll(filepath.Join(root, migrationsDir), 0o750); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"0001_kept.sql", "0002_edited.sql", "0003_renamed.sql", "0004_removed.sql"} {
		write(name, "SELECT '"+name+"';\n")
	}
	run("init", "-q")
	run("add", ".")
	run("-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "base")
	base := run("rev-parse", "HEAD")

	write("0005_new.sql", "SELECT 5;\n")
	run("add", ".")
	if lost, err := lostMigrations(root, base); err != nil || len(lost) != 0 {
		t.Fatalf("a new migration was reported: %v, %v", lost, err)
	}
	write("0002_edited.sql", "SELECT 2;\n")
	if err := os.Rename(path("0003_renamed.sql"), path("0006_renamed.sql")); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path("0004_removed.sql")); err != nil {
		t.Fatal(err)
	}
	lost, err := lostMigrations(root, base)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"M\t" + migrationsDir + "/0002_edited.sql", "D\t" + migrationsDir + "/0003_renamed.sql", "D\t" + migrationsDir + "/0004_removed.sql"}
	if strings.Join(lost, "\n") != strings.Join(want, "\n") {
		t.Fatalf("lost = %q, want %q", lost, want)
	}
}

// The base is what main had, wherever the check runs.
func TestComparisonBase(t *testing.T) {
	root := t.TempDir()
	run := func(dir string, args ...string) string {
		t.Helper()
		out, err := git(dir, append([]string{"-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false"}, args...)...)
		if err != nil {
			t.Fatalf("git %v: %v", args, err)
		}
		return out
	}
	commit := func(dir, name string) string {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(name), 0o600); err != nil {
			t.Fatal(err)
		}
		run(dir, "add", ".")
		run(dir, "commit", "-q", "-m", name)
		return run(dir, "rev-parse", "HEAD")
	}
	run(root, "init", "-q")
	first := commit(root, "first")
	second := commit(root, "second")
	run(root, "update-ref", "refs/remotes/origin/main", second)

	t.Run("on main, after a merge, it is what main had before", func(t *testing.T) {
		if base, err := comparisonBase(root); err != nil || base != first {
			t.Fatalf("base = %q, %v; want the parent %q", base, err, first)
		}
	})
	t.Run("on a branch of main it is the commit the branch started from", func(t *testing.T) {
		run(root, "checkout", "-q", "-b", "topic")
		commit(root, "topic")
		if base, err := comparisonBase(root); err != nil || base != second {
			t.Fatalf("base = %q, %v; want %q", base, err, second)
		}
	})
	t.Run("without the history of main it says so instead of comparing with nothing", func(t *testing.T) {
		shallow := t.TempDir()
		run(shallow, "clone", "-q", "--depth=1", "--no-local", "file://"+root, ".")
		if base, err := comparisonBase(shallow); err == nil {
			t.Fatalf("a shallow clone got the base %q", base)
		}
		if _, err := comparisonBase(t.TempDir()); err == nil {
			t.Fatal("a directory that is no repository got a base")
		}
	})
}
