package repo

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// guestSQLList names the statements about users that do not mention is_guest,
// each with the reason. It is a file so that several changes can remove their
// own lines from it.
const guestSQLList = "internal/repo/testdata/guest_sql.txt"

var (
	aboutUsers = regexp.MustCompile(`(?i)\b(FROM|JOIN|UPDATE|INTO|USING)\s+users\b|\bFROM\s[^()]*,\s*users\b`)
	listedSQL  = regexp.MustCompile(`^(\S+ \S+) (\d+) (.{10,})$`)
)

// TestEverySQLStatementAboutUsersDecidesAboutGuests reads the SQL of the
// production code. Guests are rows of users (internal/perm/guest.go), so
// every statement that reads or writes that table either says what it does
// with them (it names is_guest) or stands in the list with the reason why it
// need not. A new statement fails here until somebody decides.
func TestEverySQLStatementAboutUsersDecidesAboutGuests(t *testing.T) {
	root := repoRoot(t)
	found := map[string]int{}
	fset := token.NewFileSet()
	for _, dir := range []string{"internal", "cmd"} {
		err := filepath.WalkDir(filepath.Join(root, dir), func(path string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
				return err
			}
			file, perr := parser.ParseFile(fset, path, nil, 0)
			if perr != nil {
				return perr
			}
			rel, _ := filepath.Rel(root, path)
			for _, decl := range file.Decls {
				for name, n := range undecidedAboutGuests(decl) {
					found[filepath.ToSlash(rel)+" "+name] += n
				}
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	listed := readGuestSQLList(t, root)
	if len(listed) < 20 || len(found) < 20 {
		t.Fatalf("%d places found, %d listed: the search or the list is broken", len(found), len(listed))
	}
	for place, n := range found {
		if listed[place] != n {
			t.Errorf("%s: %d statements about users that do not say is_guest, %s has %d: what happens to a guest here?", place, n, guestSQLList, listed[place])
		}
	}
	for place := range listed {
		if found[place] == 0 {
			t.Errorf("%s: %s is decided or gone, remove the line", guestSQLList, place)
		}
	}
}

func readGuestSQLList(t *testing.T, root string) map[string]int {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(root, guestSQLList))
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]int{}
	for i, line := range strings.Split(string(raw), "\n") {
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		m := listedSQL.FindStringSubmatch(line)
		if m == nil || out[m[1]] != 0 {
			t.Fatalf("%s:%d: want each place once, as \"file function count reason\": %s", guestSQLList, i+1, line)
		}
		n, err := strconv.Atoi(m[2])
		if err != nil {
			t.Fatal(err)
		}
		out[m[1]] = n
	}
	return out
}

// undecidedAboutGuests counts the statements about users without is_guest in
// one declaration, by the name of the function, variable or constant.
func undecidedAboutGuests(decl ast.Decl) map[string]int {
	out := map[string]int{}
	count := func(name string, node ast.Node) {
		if node == nil {
			return
		}
		for _, sql := range stringsIn(node) {
			if aboutUsers.MatchString(sql) && !strings.Contains(sql, "is_guest") {
				out[name]++
			}
		}
	}
	switch d := decl.(type) {
	case *ast.FuncDecl:
		if d.Body != nil {
			count(d.Name.Name, d.Body)
		}
	case *ast.GenDecl:
		for _, spec := range d.Specs {
			if v, ok := spec.(*ast.ValueSpec); ok {
				for _, value := range v.Values {
					count(v.Names[0].Name, value)
				}
			}
		}
	}
	return out
}

// stringsIn returns the string expressions below node. The literals of one
// concatenation count as one text, with a gap for what is computed.
func stringsIn(node ast.Node) []string {
	var out []string
	ast.Inspect(node, func(n ast.Node) bool {
		expr, ok := n.(ast.Expr)
		if !ok {
			return true
		}
		if sql, isText := literalText(expr); isText {
			out = append(out, sql)
			return false
		}
		return true
	})
	return out
}

func literalText(e ast.Expr) (string, bool) {
	switch e := e.(type) {
	case *ast.BasicLit:
		return strings.Trim(e.Value, "`\""), e.Kind == token.STRING
	case *ast.BinaryExpr:
		left, okLeft := literalText(e.X)
		right, okRight := literalText(e.Y)
		return left + " … " + right, e.Op == token.ADD && (okLeft || okRight)
	}
	return "", false
}

func TestTheGuestSQLSearchFindsWhatItShould(t *testing.T) {
	const src = "package p\nconst cols = `id`\nvar later = `UPDATE users SET bio = ''`\n" +
		"func undecided() { q(`SELECT `+cols+` FROM users WHERE id = $1 AND `+active()+` AND NOT is_bot`) }\n" +
		"func decided() { q(`SELECT `+cols+` FROM users WHERE `+active()+` AND NOT is_guest`) }\n" +
		"func comma() { q(`SELECT 1 FROM instance_settings s, users u`) }\n" +
		"func otherTable() { q(`SELECT 1 FROM user_roles`); q(\"no users here\") }\n"
	file, err := parser.ParseFile(token.NewFileSet(), "p.go", src, 0)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]int{}
	for _, d := range file.Decls {
		for name, n := range undecidedAboutGuests(d) {
			got[name] += n
		}
	}
	want := map[string]int{"later": 1, "undecided": 1, "comma": 1}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("found %v, want %v", got, want)
	}
}
