//go:build integration

package push

import (
	"testing"

	"github.com/mnema-xyz/talk/v4/internal/perm"
)

func TestAPushSaysInWordsThatTheSenderIsAGuest(t *testing.T) {
	e := newEnv(t, 201)
	bob := e.member("bob")
	guest := member{id: perm.NewGuestID(), name: "owner"} // called like somebody else
	e.publish(message(guest, e.general, "call me"))
	got := e.pushedTo("/device/bob", 1)
	if p := e.content(bob, got[0]); p.Title != "Display owner (guest) (#general)" {
		t.Fatalf("title %q does not say that a guest wrote it", p.Title)
	}
}
