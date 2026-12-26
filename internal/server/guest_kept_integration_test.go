//go:build integration

package server

import (
	"net/http"
	"testing"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/guest"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

func (w *cleanUpWorld) addresses() int {
	return w.countRows(`SELECT COUNT(*) FROM guests WHERE address IS NOT NULL`)
}

func TestAGuestIsKeptAndTheirAddressGoesAfterItsDays(t *testing.T) {
	w := newCleanUpWorld(t)
	w.router.guests.RetentionDays = 0
	w.guest("Quoxkept", "wordofkept", false)
	w.after(7*day - time.Minute)
	if w.addresses() != 1 {
		t.Fatal("the address is gone before its days are over")
	}
	w.after(400 * day)
	if w.addresses() != 0 {
		t.Error("the address is kept")
	}
	w.wantThere("without a retention", "Quoxkept", "wordofkept")
}

func TestAnOpenReportKeepsAnAddressThirtyDaysAtMost(t *testing.T) {
	w := newCleanUpWorld(t)
	w.router.guests.RetentionDays = 0
	_, msg := w.guest("Quoxrep", "wordofrep", false)
	wantStatus(t, "report", w.anna.post("/api/messages/"+msg.String()+"/report", map[string]any{"category": "spam"}), http.StatusCreated)
	w.after(30*day - time.Minute)
	if w.addresses() != 1 {
		t.Fatal("the report did not keep the address")
	}
	w.after(30*day + time.Minute)
	if w.addresses() != 0 {
		t.Error("the address is kept beyond thirty days")
	}
}

func TestNoAddressIsStoredWithoutDays(t *testing.T) {
	w := newCleanUpWorld(t)
	w.guest("Quoxbefore", "", true)
	w.router.guests.AddressDays = 0
	w.guest("Quoxnone", "", true)
	if w.addresses() != 1 {
		t.Fatal("an address was stored although none is kept")
	}
	w.after(0)
	if w.addresses() != 0 {
		t.Error("an address stored earlier is kept")
	}
}

func TestOnlyTheOwnerIsToldTheAddressOfAGuest(t *testing.T) {
	w := newCleanUpWorld(t)
	w.guest("Quoxaddr", "", true)
	admin := w.quickMember(w.owner, "boss")
	assignRoles(t, w.owner, admin, createRole(t, w.owner, "bosses", perm.Administrator))
	address := func(c *client) *string {
		t.Helper()
		var out guest.AdminOverview
		res := c.get(guestOverview)
		wantStatus(t, "overview", res, http.StatusOK)
		res.decode(t, &out)
		if len(out.Visits) != 1 {
			t.Fatalf("visits: %+v", out.Visits)
		}
		return out.Visits[0].Address
	}
	if got := address(w.owner); got == nil || *got == "" {
		t.Error("the Owner is not told the address")
	}
	if got := address(admin); got != nil {
		t.Errorf("an administrator is told %q", *got)
	}
}

func TestAGuestsProfileSaysWhoInvitedThemAlsoAfterTheInviterIsGone(t *testing.T) {
	w := newCleanUpWorld(t)
	link := makeGuestLink(t, w.anna, map[string]any{"channel_id": w.chat})
	_, me := comeIn(t, w.app, link.Code, "Max")
	invited := func(what string) *auth.GuestInvite {
		t.Helper()
		var u auth.User
		res := w.owner.get("/api/users/" + me.ID.String())
		wantStatus(t, what, res, http.StatusOK)
		res.decode(t, &u)
		if u.Invited == nil || u.Invited.At.IsZero() {
			t.Fatalf("%s: %+v", what, u.Invited)
		}
		return u.Invited
	}
	if by := invited("inside").By; by == nil || by.ID != w.anna.user.ID || by.DisplayName == "" {
		t.Fatalf("invited by %+v", by)
	}
	wantStatus(t, "delete the inviter", w.anna.post("/api/users/me/delete", map[string]any{"current_password": "member-password-123"}), http.StatusNoContent)
	if by := invited("after").By; by != nil {
		t.Errorf("an erased member is named: %+v", by)
	}
	if n := w.countRows(`SELECT COUNT(*) FROM guest_links WHERE closed_at IS NULL`); n != 0 {
		t.Errorf("%d links of the erased member still let somebody in", n)
	}
}
