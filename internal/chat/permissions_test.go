package chat

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/activity"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/chat/channels"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
)

// A handler built without a permission service must not come up: every way
// of mounting its routes panics, so the server fails to start instead of
// serving channels nobody checks.
func TestMountingAHandlerWithoutPermissionsPanics(t *testing.T) {
	for name, mount := range map[string]func(*Handler){
		"member routes": func(h *Handler) { h.Mount(chi.NewRouter()) },
		"admin routes":  func(h *Handler) { h.MountAdmin(chi.NewRouter()) },
		"bot routes": func(h *Handler) {
			h.MountBot(chi.NewRouter(), func(next http.Handler) http.Handler { return next })
		},
		"direct messages": func(h *Handler) { h.DMs() },
	} {
		t.Run(name, func(t *testing.T) {
			defer func() {
				if recover() == nil {
					t.Fatal("mounted without a permission service")
				}
			}()
			mount(&Handler{})
		})
	}
}

// The channel list shows nothing when the permission state cannot be asked.
func TestChannelListFailsWithoutPermissions(t *testing.T) {
	r := httptest.NewRequest("GET", "/", nil)
	cats := []core.Category{{ID: uuid.New(), Channels: []core.Channel{{ID: uuid.New()}}}}
	uncat := []core.Channel{{ID: uuid.New()}}
	gotCats, gotUncat, err := channels.VisibleHierarchy(nil, r, cats, uncat)
	if err == nil || gotCats != nil || gotUncat != nil {
		t.Fatalf("hierarchy: %+v %+v %v", gotCats, gotUncat, err)
	}
}

// listed is a member with 60 seconds and the given number of messages, shown
// by the community unless the test says otherwise.
func listed(id uuid.UUID, messages int64, change ...func(*activity.Totals)) core.Member {
	m := core.Member{User: auth.User{ID: id}, Activity: activity.Totals{VoiceSeconds: 60, MessageCount: messages, Enabled: true}}
	for _, f := range change {
		f(&m.Activity)
	}
	return m
}

// totals renders what a member's entry holds, "60/6"; 0 is left out of the
// answer.
func totals(m core.Member) string {
	return fmt.Sprintf("%d/%d", m.VoiceSeconds, m.MessageCount)
}

// A member's total shown to a caller drops the messages in channels the
// caller cannot view; callers who see everything get the stored total.
func TestEnrichMembersSubtractsHiddenMessages(t *testing.T) {
	a, b := uuid.New(), uuid.New()
	members := []core.Member{listed(a, 10), listed(b, 3)}
	got := enrichMembers(members, uuid.New(), nil, nil, map[uuid.UUID]int64{a: 4, b: 5})
	if totals(got[0]) != "60/6" || totals(got[1]) != "60/0" {
		t.Fatalf("counts: %s %s", totals(got[0]), totals(got[1]))
	}
	got = enrichMembers(members, uuid.New(), nil, nil, nil)
	if totals(got[0]) != "60/10" || totals(got[1]) != "60/3" {
		t.Fatalf("stored totals: %s %s", totals(got[0]), totals(got[1]))
	}
}

// The list is read once for everybody, so who may see which total is decided
// per viewer: a hidden member's only by themselves, nobody's while the
// community shows none.
func TestEnrichMembersShowsTotalsOnlyToWhoMaySeeThem(t *testing.T) {
	hidden, open := uuid.New(), uuid.New()
	hide := func(a *activity.Totals) { a.Hidden = true }
	off := func(a *activity.Totals) { a.Enabled = false }
	on := []core.Member{listed(hidden, 10, hide), listed(open, 3)}
	for _, tc := range []struct {
		name    string
		members []core.Member
		viewer  uuid.UUID
		want    [2]string
	}{
		{"another member", on, open, [2]string{"0/0", "60/3"}},
		{"the member who hides theirs", on, hidden, [2]string{"60/10", "60/3"}},
		{"the community switch off", []core.Member{listed(hidden, 10, off, hide), listed(open, 3, off)}, hidden, [2]string{"0/0", "0/0"}},
	} {
		got := enrichMembers(tc.members, tc.viewer, nil, nil, map[uuid.UUID]int64{})
		if totals(got[0]) != tc.want[0] || totals(got[1]) != tc.want[1] {
			t.Errorf("%s: %s %s, want %v", tc.name, totals(got[0]), totals(got[1]), tc.want)
		}
	}
	if totals(on[0]) != "0/0" {
		t.Fatal("the shared list was changed for one viewer")
	}
}
