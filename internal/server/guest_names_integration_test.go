//go:build integration

package server

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// guestMarks walks an answer and reports, for every object whose field about
// is the id, whether field mark says it is a guest.
func guestMarks(node any, about string, id uuid.UUID, mark string, out *[]bool) {
	switch n := node.(type) {
	case []any:
		for _, v := range n {
			guestMarks(v, about, id, mark, out)
		}
	case map[string]any:
		if n[about] == id.String() {
			marked, _ := n[mark].(bool)
			*out = append(*out, marked)
		}
		for _, v := range n {
			guestMarks(v, about, id, mark, out)
		}
	}
}

// nameOfGuest says where one answer names the person: the object that holds
// their id in field about, with their name, and the mark that goes with it.
type nameOfGuest struct{ path, about, mark string }

func TestEveryAnswerThatNamesAGuestSaysSo(t *testing.T) {
	a := newApp(t, false)
	admin := a.seedAdmin()
	member := a.register(admin, "member")
	guest := a.newGuest(admin)
	channel := a.createChannel(admin, "general", "text")
	ctx := context.Background()
	root, reply := uuid.New(), uuid.New()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := a.db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO messages (id, channel_id, user_id, content) VALUES ($1, $2, $3, 'findme from the door')`, root, channel, guest)
	exec(`INSERT INTO messages (id, channel_id, user_id, content, parent_id) VALUES ($1, $2, $3, 'findme in the thread', $4)`, reply, channel, guest, root)
	want := func(res response, status int) {
		t.Helper()
		if res.status != status {
			t.Fatalf("status %d, want %d: %s", res.status, status, res.body)
		}
	}
	history := "/api/channels/" + channel.String() + "/messages"
	want(member.post(history, map[string]any{"content": "welcome", "reply_to_id": root}), http.StatusCreated)
	want(member.post("/api/messages/"+root.String()+"/forward", map[string]any{"channel_id": channel}), http.StatusCreated)
	var forwarded uuid.UUID
	if err := a.db.QueryRow(ctx, `SELECT id FROM messages WHERE forwarded`).Scan(&forwarded); err != nil {
		t.Fatal(err)
	}
	want(member.post("/api/messages/"+root.String()+"/report", map[string]any{"category": "spam"}), http.StatusCreated)
	want(member.put("/api/me/blocks/"+guest.String(), nil), http.StatusNoContent)
	want(member.post("/api/me/reminders", map[string]any{"message_id": root, "remind_at": time.Now().Add(time.Hour).UTC().Format(time.RFC3339)}), http.StatusCreated)
	want(admin.post("/api/admin/users/"+guest.String()+"/ban", map[string]any{"reason": "spam", "duration_seconds": nil}), http.StatusNoContent)

	places := []nameOfGuest{
		{history, "user_id", "is_guest"},                                               // the message, and the quote above the reply
		{"/api/messages/" + forwarded.String() + "/forward", "id", "is_guest"},         // the author of the forwarded original
		{"/api/search?q=findme", "user_id", "is_guest"},                                // hits and the roots of replies
		{"/api/admin/reports", "id", "is_guest"},                                       // the reported person
		{"/api/users/" + guest.String(), "id", "is_guest"},                             // the profile, read with auth.UserColumns like everybody in a Talk
		{"/api/me/blocks", "user_id", "is_guest"},                                      //
		{"/api/me/reminders", "author_id", "author_is_guest"},                          //
		{"/api/admin/bans", "user_id", "is_guest"},                                     //
		{"/api/admin/audit-log?action=moderation.ban", "target_id", "target_is_guest"}, //
	}
	check := func(guestNow bool) {
		t.Helper()
		for _, p := range places {
			res := member.get(p.path)
			if strings.HasPrefix(p.path, "/api/admin/") {
				res = admin.get(p.path)
			}
			want(res, http.StatusOK)
			var body any
			res.decode(t, &body)
			var marks []bool
			guestMarks(body, p.about, guest, p.mark, &marks)
			if len(marks) == 0 || slices.Contains(marks, !guestNow) {
				t.Errorf("%s: guest=%v, marks %v in %s", p.path, guestNow, marks, res.body)
			}
			// A member's payload does not even hold the field.
			if !guestNow && strings.Contains(string(res.body), "is_guest") {
				t.Errorf("%s: the field is there for a member: %s", p.path, res.body)
			}
		}
	}
	check(true)
	var reportID uuid.UUID
	if err := a.db.QueryRow(ctx, `SELECT id FROM message_reports`).Scan(&reportID); err != nil {
		t.Fatal(err)
	}
	var detail struct {
		Snapshot json.RawMessage `json:"snapshot"`
	}
	admin.get("/api/admin/reports/"+reportID.String()).decode(t, &detail)
	if !strings.Contains(string(detail.Snapshot), `"is_guest":true`) {
		t.Errorf("the report's copy of the message: %s", detail.Snapshot)
	}
	// The same account as a member. The report's copy keeps what was so when
	// it was made, so it stays out of the second round.
	exec(`UPDATE users SET is_guest = FALSE WHERE id = $1`, guest)
	check(false)
}
