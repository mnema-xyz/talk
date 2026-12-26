//go:build integration

package server

import (
	"context"
	"net/http"
	"strconv"
	"testing"
)

// hiddenTotals has insider hide their activity totals and gives those totals
// numbers nothing else carries. A number is recognised by its first seven
// digits: what a viewer is shown leaves out the messages in channels they
// cannot see, which only moves the last ones.
func (w *canaryWorld) hiddenTotals(t *testing.T) {
	t.Helper()
	wantStatus(t, "hide totals", w.insider.put("/api/users/me/privacy", map[string]any{"hide_activity": true}), http.StatusOK)
	number := func(what string) int64 {
		head := strconv.Itoa(7_700_000 + w.rng.IntN(100_000))
		w.words[head], w.wordWhat[head] = clsTotals, what
		n, err := strconv.ParseInt(head+"50000", 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	voice, private, messages := number("insider talk time"), number("insider private talk time"), number("insider message count")
	if _, err := w.a.db.Exec(context.Background(), `UPDATE users SET public_voice_seconds = $2, voice_seconds = $3, message_count = $4 WHERE id = $1`,
		w.insider.user.ID, voice, private, messages); err != nil {
		t.Fatal(err)
	}
}
