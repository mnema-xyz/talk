//go:build integration

package server

import (
	"net/http"
	"testing"

	"github.com/google/uuid"
)

// rounds has the Owner ask two rounds: one in the Staff channel for an open
// Talk, and one in the open channel for a Talk only Staff see. The second card
// carries the id of that Talk, which says nothing by itself; its name must
// reach nobody outside Staff. So the name is a Staff word, and the id is not
// recorded as hidden. The answers go out on the sockets.
func (w *canaryWorld) rounds(t *testing.T) {
	t.Helper()
	open := w.hide(clsOpen, "channel", "open talk", w.channel(t, "hall-"+w.word(clsOpen, "open talk name"), "voice", uuid.Nil))
	secret := w.channel(t, "den-"+w.word(clsStaff, "staff round talk name"), "voice", w.staffCat)
	w.private(t, "channels", secret)

	staff := askRound(t, w.owner, w.staffText, "in? "+w.word(clsStaff, "staff round question"), map[string]any{"talk_id": open})
	w.hide(clsStaff, "message", "staff round", staff.ID)
	plain := askRound(t, w.owner, w.open, "in? "+w.word(clsOpen, "open round question"), map[string]any{"talk_id": secret})
	w.hide(clsOpen, "message", "open round", plain.ID)
	wantStatus(t, "insider is in at Staff", sayIn(w.insider, staff, true), http.StatusOK)
	wantStatus(t, "insider is in", sayIn(w.insider, plain, true), http.StatusOK)
	wantStatus(t, "outsider is in", sayIn(w.outsider, plain, true), http.StatusOK)
	wantStatus(t, "outsider at Staff", sayIn(w.outsider, staff, true), http.StatusNotFound)
}
