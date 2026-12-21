//go:build integration

package server

import (
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/mnema-xyz/talk/v3/internal/chat/messages"
)

// Every edit keeps a version and an audit entry with the text before and
// after, so a member's edits have a budget of their own (R11-06), and an edit
// that changes nothing writes neither.

func TestEditingHasABudgetPerMember(t *testing.T) {
	f := newMessageModerationFixture(t, false)
	id := f.a.send(f.user, f.channel, "v0")
	path := f.path("/messages/" + id.String())
	for i := 0; i < messages.EditsPerMinute; i++ {
		res := f.user.put(path, map[string]string{"content": fmt.Sprintf("v%d", i+1)})
		if res.status != http.StatusOK {
			t.Fatalf("edit %d: %d %s", i, res.status, res.body)
		}
	}
	wantRateLimited(t, "edit over budget", f.user.put(path, map[string]string{"content": "one more"}))
	if n := len(entriesOf(t, f, "message.edit")); n != messages.EditsPerMinute {
		t.Fatalf("audit entries: %d, want %d", n, messages.EditsPerMinute)
	}
}

func TestEditingToTheSameTextWritesNothing(t *testing.T) {
	f := newMessageModerationFixture(t, false)
	id := f.a.send(f.user, f.channel, "same")
	path := f.path("/messages/" + id.String())
	for i := 0; i < 3; i++ {
		wantStatus(t, "same-text edit", f.user.put(path, map[string]string{"content": "same"}), http.StatusOK)
	}
	if n := len(entriesOf(t, f, "message.edit")); n != 0 {
		t.Fatalf("unchanged edits wrote %d audit entries", n)
	}
	if res := f.history(f.mod, id); res.status != http.StatusOK || strings.Contains(string(res.body), "same") {
		t.Fatalf("unchanged edits kept versions: %d %s", res.status, res.body)
	}
	wantStatus(t, "real edit", f.user.put(path, map[string]string{"content": "different"}), http.StatusOK)
	if n := len(entriesOf(t, f, "message.edit")); n != 1 {
		t.Fatalf("a real edit wrote %d audit entries, want 1", n)
	}
}

func TestReactingHasABudgetPerMember(t *testing.T) {
	f := newMessageModerationFixture(t, false)
	id := f.a.send(f.user, f.channel, "react to me")
	path := "/api/messages/" + id.String() + "/reactions"
	for i := 0; i < messages.ReactionsPerMinute; i++ {
		if res := f.user.post(path, map[string]string{"emoji": "👍"}); res.status != http.StatusOK {
			t.Fatalf("toggle %d: %d %s", i, res.status, res.body)
		}
	}
	wantRateLimited(t, "reaction over budget", f.user.post(path, map[string]string{"emoji": "👍"}))
	wantStatus(t, "reaction by a peer", f.peer.post(path, map[string]string{"emoji": "👍"}), http.StatusOK)
}
