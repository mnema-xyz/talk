//go:build integration

package authn

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/perm/permtest"
)

func TestAuthHandlersPropagateDatabaseCancellation(t *testing.T) {
	p, admin, member := authFixture(t)
	for _, tc := range []struct {
		name, query, body string
		handler           func(*Handler) httpx.HandlerFunc
		id                uuid.UUID
	}{
		{"logout all", "UPDATE users SET token_version", "", func(h *Handler) httpx.HandlerFunc { return h.logoutAll }, member.ID},
		{"locale", "UPDATE users SET locale", `{"locale":"en"}`, func(h *Handler) httpx.HandlerFunc { return h.setLocale }, member.ID},
		{"profile", "UPDATE users SET display_name", `{"display_name":"new"}`, func(h *Handler) httpx.HandlerFunc { return h.updateProfile }, member.ID},
		{"presence", "UPDATE users SET presence", `{"presence":"away"}`, func(h *Handler) httpx.HandlerFunc { return h.setPresence }, member.ID},
		{"status", "UPDATE users SET status_text", `{"status_text":"busy"}`, func(h *Handler) httpx.HandlerFunc { return h.setStatus }, member.ID},
		{"profile load", "FROM users WHERE id = $1", "", func(h *Handler) httpx.HandlerFunc { return h.getUser }, member.ID},
		{"profile stats", "SELECT public_voice_seconds", "", func(h *Handler) httpx.HandlerFunc { return h.getUser }, member.ID},
		{"confirm password", "SELECT password_hash FROM users", "", nil, member.ID},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fault := authHookPool(t, p, &authQueryHook{match: tc.query, cancel: true})
			h := NewHandler(&auth.Sessions{DB: fault, Secret: secret, TTL: time.Hour}, permtest.NewFixture().Service(), &events.Recorder{})
			if tc.handler == nil {
				if wait, err := h.ConfirmPassword(context.Background(), member.ID, testPassword); wait != 0 || !errors.Is(err, context.Canceled) {
					t.Fatalf("confirmation = %v, %v", wait, err)
				}
				return
			}
			w := authRequest(t, tc.handler(h), admin, tc.body, tc.id)
			if w.Code != http.StatusInternalServerError {
				t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
			}
			if len(w.Result().Cookies()) != 0 {
				t.Fatal("failed operation changed session cookie")
			}
		})
	}
}

// Failed validation must return an API error and retain the current cookie.
func TestChangePasswordValidationKeepsTheCookie(t *testing.T) {
	p, _, member := authFixture(t)
	h := NewHandler(&auth.Sessions{DB: p}, permtest.NewFixture().Service(), &events.Recorder{})
	w := authRequest(t, h.changePassword, member, `{"current_password":"unused","new_password":"short"}`, member.ID)
	if w.Code != 400 || len(w.Result().Cookies()) != 0 {
		t.Fatalf("password validation status=%d cookies=%d", w.Code, len(w.Result().Cookies()))
	}
}

func TestUpdateDisplayNameKeepsTheStoredBio(t *testing.T) {
	p, _, member := authFixture(t)
	ctx := context.Background()
	if _, err := auth.UpdateProfile(ctx, p, member.ID, "before", "my bio"); err != nil {
		t.Fatal(err)
	}
	u, err := auth.UpdateDisplayName(ctx, p, member.ID, "after")
	if err != nil {
		t.Fatal(err)
	}
	if u.DisplayName != "after" || u.Bio != "my bio" {
		t.Fatalf("display name %q, bio %q", u.DisplayName, u.Bio)
	}
	if _, err := auth.UpdateDisplayName(ctx, p, uuid.New(), "x"); err == nil {
		t.Fatal("unknown user accepted")
	}
}

// What a profile costs must not tell who hides their activity: the messages in
// channels the viewer cannot see are counted for a total that is shown only.
// A member who hides many and one who has none yet cost the same.
func TestAProfileCountsUnseenMessagesOnlyForATotalItShows(t *testing.T) {
	p, viewer, member := authFixture(t)
	counted := 0
	h := NewHandler(&auth.Sessions{DB: p, Secret: secret, TTL: time.Hour}, permtest.NewFixture().Service(), &events.Recorder{})
	h.HiddenMessages = func(context.Context, perm.Subject, uuid.UUID) (int64, error) {
		counted++
		return 19_998, nil
	}
	for _, tc := range []struct {
		name     string
		messages int
		hidden   bool
		viewer   *auth.User
		counts   int
		shown    bool
	}{
		{"none yet", 0, false, viewer, 0, false},
		{"hidden, many messages", 20_000, true, viewer, 0, false},
		{"hidden, none", 0, true, viewer, 0, false},
		{"shown", 20_000, false, viewer, 1, true},
		{"their own, hidden", 20_000, true, member, 1, true},
	} {
		if _, err := p.Exec(context.Background(), `UPDATE users SET message_count = $2, activity_hidden = $3 WHERE id = $1`, member.ID, tc.messages, tc.hidden); err != nil {
			t.Fatal(err)
		}
		counted = 0
		w := authRequest(t, h.getUser, tc.viewer, "", member.ID)
		if w.Code != http.StatusOK || counted != tc.counts {
			t.Errorf("%s: %d, counted %d times, want %d", tc.name, w.Code, counted, tc.counts)
		}
		if shown := strings.Contains(w.Body.String(), `"message_count":2`); shown != tc.shown {
			t.Errorf("%s: %s", tc.name, w.Body.String())
		}
	}
}
