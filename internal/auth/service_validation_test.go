package auth

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
)

func TestServiceValidationRejectsBeforeDatabaseAccess(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct{ username, displayName, password, invite string }{
		{"ab", "", testPassword, "code123"},
		{"validuser", "", "short", "code123"},
		{"validuser", strings.Repeat("x", MaxDisplayNameLen+1), testPassword, "code123"},
		{"validuser", "", testPassword, ""},
		{"validuser", "", testPassword, strings.Repeat("x", maxInviteCodeChars+1)},
	} {
		if u, err := Register(ctx, nil, tc.username, tc.displayName, tc.password, tc.invite); u != nil || err == nil {
			t.Fatalf("invalid registration = %+v, %v", u, err)
		}
	}
	if _, err := ChangePassword(ctx, nil, uuid.Nil, testPassword, "short"); err == nil {
		t.Fatal("short new password accepted")
	}
	if _, err := UpdateProfile(ctx, nil, uuid.Nil, strings.Repeat("x", MaxDisplayNameLen+1), ""); err == nil {
		t.Fatal("long display name accepted")
	}
	if _, err := UpdateProfile(ctx, nil, uuid.Nil, "valid", strings.Repeat("x", MaxBioLen+1)); err == nil {
		t.Fatal("long bio accepted")
	}
	if _, err := SetPresence(ctx, nil, uuid.Nil, "offline"); err == nil {
		t.Fatal("offline presence accepted")
	}
	if _, err := SetStatusText(ctx, nil, uuid.Nil, strings.Repeat("x", MaxStatusTextLen+1), nil); err == nil {
		t.Fatal("long status accepted")
	}
}

// Neither the username nor the display name of a new account may read as the
// system's, whatever the spelling; it is refused before the database is asked.
func TestNoNewAccountReadsAsTheSystem(t *testing.T) {
	for _, tc := range []struct{ username, display string }{
		{"system", ""}, {"System", ""}, {"s_y_s_t_e_m", ""}, {"mnema_talk", ""}, {"Mnema Talk", ""}, {"mnema.talk", ""},
		{"mnema_talk______________xyz", ""}, // the display name starts as its first 24 characters
		{"nora", "System"}, {"nora", "MNEMA TALK"}, {"nora", "[System]"}, {"nora", "Syst\u0435m"},
	} {
		if _, err := Register(context.Background(), nil, tc.username, tc.display, testPassword, "code123"); !errors.Is(err, httpx.ErrSystemName) {
			t.Errorf("%q, %q: %v", tc.username, tc.display, err)
		}
	}
	for _, name := range []string{"systems", "system_admin", "mnema", "nora"} {
		if err := ValidateUsername(name); err != nil {
			t.Errorf("%q: %v", name, err)
		}
	}
}
