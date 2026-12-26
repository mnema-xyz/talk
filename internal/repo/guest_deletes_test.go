package repo

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// TestWhatChangesAMessageSaysWhenItWasWritten: which guests are told that a
// message is gone, or of its reactions, hangs on when it was written
// (perm.GuestVisit.Sees). The time is not sent, so nothing else would show that
// a publisher left it out: its guests would go on reading a deleted message.
func TestWhatChangesAMessageSaysWhenItWasWritten(t *testing.T) {
	root := repoRoot(t)
	found := 0
	err := filepath.WalkDir(filepath.Join(root, "internal"), func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return err
		}
		fset := token.NewFileSet()
		file, err := parser.ParseFile(fset, path, nil, parser.SkipObjectResolution)
		if err != nil {
			return err
		}
		ast.Inspect(file, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok || calledName(call) != "BroadcastChannel" || len(call.Args) != 2 {
				return true
			}
			lit, ok := call.Args[1].(*ast.CompositeLit)
			if !ok || !slices.Contains([]string{"MessageDelete", "ReactionResult"}, typeName(lit.Type)) {
				return true
			}
			found++
			if !setsField(lit, "CreatedAt") {
				t.Errorf("%s: %s without CreatedAt", fset.Position(lit.Pos()), typeName(lit.Type))
			}
			return true
		})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if found < 6 {
		t.Fatalf("only %d publications were found: the search is broken", found)
	}
}

func calledName(call *ast.CallExpr) string {
	if sel, ok := call.Fun.(*ast.SelectorExpr); ok {
		return sel.Sel.Name
	}
	return ""
}

func typeName(e ast.Expr) string {
	switch t := e.(type) {
	case *ast.SelectorExpr:
		return t.Sel.Name
	case *ast.Ident:
		return t.Name
	}
	return ""
}

func setsField(lit *ast.CompositeLit, name string) bool {
	return slices.ContainsFunc(lit.Elts, func(e ast.Expr) bool {
		kv, ok := e.(*ast.KeyValueExpr)
		if !ok {
			return false
		}
		key, ok := kv.Key.(*ast.Ident)
		return ok && key.Name == name
	})
}
