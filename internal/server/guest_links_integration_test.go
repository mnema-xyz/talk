//go:build integration

package server

import (
	"net/http"
	"strings"
	"testing"

	"github.com/mnema-xyz/talk/v4/internal/guest"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

const (
	guestLinks    = "/api/guest-links"
	myGuestLinks  = "/api/me/guest-links"
	guestOverview = "/api/admin/guests"
	guestSettings = "/api/admin/guests/settings"
)

func openTalks(t *testing.T) {
	t.Helper()
	t.Cleanup(perm.OpenGuestsForTests(perm.GuestsOpen{Talk: true}))
}

func TestGuestLinksAreOnUntilTheOwnerSwitchesThemOff(t *testing.T) {
	a := newApp(t, false)
	owner := a.seedAdmin()
	var out guest.AdminOverview
	res := owner.get(guestOverview)
	wantStatus(t, "overview", res, http.StatusOK)
	res.decode(t, &out)
	if !out.Settings.Enabled {
		t.Errorf("guest links are off: %+v", out.Settings)
	}
}

func TestAMemberSharesATalkSeesTheLinkAndClosesIt(t *testing.T) {
	openTalks(t)
	a := newApp(t, false)
	owner := a.seedAdmin()
	member := a.quickMember(owner, "anna")
	talk, chat := a.createChannel(owner, "lounge", "voice"), a.createChannel(owner, "general", "text")

	res := member.post(guestLinks, map[string]any{"channel_id": talk, "hours": 1, "max_guests": 2})
	wantStatus(t, "make", res, http.StatusCreated)
	var link guest.Link
	res.decode(t, &link)
	if len(link.Code) != 8 || link.Scope != perm.GuestTalk || link.ChannelID != talk {
		t.Fatalf("the link: %s", res.body)
	}
	wantStatus(t, "a kind that is shut", member.post(guestLinks, map[string]any{"channel_id": chat}), http.StatusNotFound)
	wantStatus(t, "a code of one's own", member.post(guestLinks, map[string]any{"channel_id": talk, "code": "abcdefgh"}), http.StatusBadRequest)

	wantStatus(t, "calling it hidden", member.post(guestLinks, map[string]any{"channel_id": talk, "hidden": true}), http.StatusBadRequest)

	var mine guest.LinkList
	res = member.get(myGuestLinks)
	wantStatus(t, "list", res, http.StatusOK)
	res.decode(t, &mine)
	if len(mine.Links) != 1 || mine.Links[0] != link || mine.MaxLive != 3 || !mine.Settings.Enabled || mine.Settings.Who != "create_invites" {
		t.Fatalf("the list: %s", res.body)
	}

	// The Owner sees that it is there, not its code: in no answer and in no
	// entry of the audit log.
	res = owner.get(guestOverview)
	wantStatus(t, "overview", res, http.StatusOK)
	log := owner.get("/api/admin/audit-log?action=guest.link_create")
	wantStatus(t, "audit log", log, http.StatusOK)
	for name, body := range map[string]string{"overview": string(res.body), "audit log": string(log.body)} {
		if !strings.Contains(body, link.ID.String()) || strings.Contains(body, link.Code) {
			t.Errorf("%s: %s", name, body)
		}
	}

	wantStatus(t, "another member closes it", a.quickMember(owner, "ben").delete(guestLinks+"/"+link.ID.String()), http.StatusNotFound)
	wantStatus(t, "close", member.delete(guestLinks+"/"+link.ID.String()), http.StatusNoContent)
	mine = guest.LinkList{}
	member.get(myGuestLinks).decode(t, &mine)
	if mine.Links == nil || len(mine.Links) != 0 {
		t.Fatalf("after closing: %+v", mine.Links)
	}
}

func TestTheSettingsForGuestLinks(t *testing.T) {
	openTalks(t)
	a := newApp(t, false)
	owner := a.seedAdmin()
	member := a.quickMember(owner, "anna")
	talk := a.createChannel(owner, "lounge", "voice")
	share := func(c *client) response { return c.post(guestLinks, map[string]any{"channel_id": talk}) }

	for name, body := range map[string]map[string]any{
		"nothing":      {},
		"who alone":    {"who": "manage_invites"},
		"no who":       {"enabled": true},
		"an odd who":   {"enabled": true, "who": "everybody"},
		"more than it": {"enabled": true, "who": "manage_invites", "x": 1},
	} {
		wantStatus(t, name, owner.put(guestSettings, body), http.StatusBadRequest)
	}
	wantStatus(t, "a member", member.put(guestSettings, map[string]any{"enabled": true, "who": "create_invites"}), http.StatusForbidden)

	wantStatus(t, "only managers", owner.put(guestSettings, map[string]any{"enabled": true, "who": "manage_invites"}), http.StatusOK)
	wantStatus(t, "a member may no more", share(member), http.StatusForbidden)
	wantStatus(t, "the Owner may", share(owner), http.StatusCreated)
	wantStatus(t, "off", owner.put(guestSettings, map[string]any{"enabled": false, "who": "manage_invites"}), http.StatusOK)
	wantStatus(t, "off for the Owner too", share(owner), http.StatusForbidden)
	if n := a.countRows(`SELECT COUNT(*) FROM audit_log WHERE action = 'settings.guests'
		AND details->'changes'->'enabled'->>'to' = 'false'`); n != 1 {
		t.Errorf("%d audit entries say that guest links were switched off", n)
	}
}
