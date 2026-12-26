package ws

import (
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
)

func TestActiveVoiceMembersExcludesGraceSeats(t *testing.T) {
	h := NewHub(nil, nil, nil, nil, openPerms())
	h.VoiceGrace = time.Hour
	t.Cleanup(h.Close)

	ch := &core.ChannelInfo{ID: openChannel(), Type: core.ChannelTypeVoice}
	if got := h.ActiveVoiceMembers(ch.ID); len(got) != 0 {
		t.Fatalf("empty room: %v", got)
	}
	alice := testClient(h, auth.User{ID: uuid.New(), Username: "alice"})
	bob := testClient(h, auth.User{ID: uuid.New(), Username: "bob"})
	h.joinVoice(alice, ch)
	h.joinVoice(bob, ch)

	got := h.ActiveVoiceMembers(ch.ID)
	if len(got) != 2 || !slices.Contains(got, alice.User.ID) || !slices.Contains(got, bob.User.ID) {
		t.Fatalf("both live: %v", got)
	}

	// Dropping alice's only socket puts her into grace: VoiceMembers still lists
	// her, ActiveVoiceMembers does not.
	h.dropVoiceForGrace(alice)
	if all := h.VoiceMembers(ch.ID); !slices.Contains(all, alice.User.ID) {
		t.Fatalf("VoiceMembers should still hold alice during grace: %v", all)
	}
	if got := h.ActiveVoiceMembers(ch.ID); !slices.Equal(got, []uuid.UUID{bob.User.ID}) {
		t.Fatalf("during alice grace: got %v, want only bob", got)
	}

	// Rejoining within grace clears h.grace so alice counts as live again.
	alice2 := testClient(h, alice.User)
	h.resumeVoice(alice2, ch)
	got = h.ActiveVoiceMembers(ch.ID)
	if len(got) != 2 || !slices.Contains(got, alice.User.ID) || !slices.Contains(got, bob.User.ID) {
		t.Fatalf("after alice rejoins: %v", got)
	}

	// A second tab keeps bob live when the first tab drops.
	bob2 := testClient(h, bob.User)
	h.joinVoice(bob2, ch)
	h.dropVoiceForGrace(bob)
	if got := h.ActiveVoiceMembers(ch.ID); !slices.Contains(got, bob.User.ID) {
		t.Fatalf("bob with second tab dropped out of active members: %v", got)
	}
}

func TestPresenceHookDistinguishesFreshJoinResumeAndRejoin(t *testing.T) {
	h := NewHub(nil, nil, nil, nil, openPerms())
	h.VoiceGrace = time.Hour
	t.Cleanup(h.Close)

	type event struct {
		user, ch        uuid.UUID
		joined, resumed bool
	}
	var got []event
	h.Presence = func(user, ch uuid.UUID, joined, resumed bool) {
		got = append(got, event{user, ch, joined, resumed})
	}

	ch := &core.ChannelInfo{ID: openChannel(), Type: core.ChannelTypeVoice}
	alice := testClient(h, auth.User{ID: uuid.New(), Username: "alice"})

	// 1. Fresh join: joined=true, resumed=false.
	h.joinVoice(alice, ch)
	// 2. Quick rejoin within grace: seat.rejoin=true, so Presence is not called.
	h.dropVoiceForGrace(alice)
	alice2 := testClient(h, alice.User)
	h.resumeVoice(alice2, ch)
	// 3. Explicit leave: joined=false, resumed=false.
	h.leaveCurrentVoice(alice2)
	// 4. Resume without a lingering seat (as after a server restart or expired
	// grace): joined=true, resumed=true.
	alice3 := testClient(h, alice.User)
	h.resumeVoice(alice3, ch)

	want := []event{
		{alice.User.ID, ch.ID, true, false},
		{alice.User.ID, ch.ID, false, false},
		{alice.User.ID, ch.ID, true, true},
	}
	if !slices.Equal(got, want) {
		t.Fatalf("presence events:\n got %+v\nwant %+v", got, want)
	}
}
