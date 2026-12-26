package ws_test

import (
	"encoding/json"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/events/registry"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/ws"
)

func visit(kind perm.GuestKind, ch uuid.UUID) *perm.GuestVisit {
	return &perm.GuestVisit{Link: perm.GuestLink{ID: uuid.New(), Kind: kind, Channel: ch}}
}

var (
	everywhere = []string{
		"guest_message_create", "guest_message_delete", "guest_message_reaction", "guest_message_update", "guest_state",
		"kicked", "pong", "server_info",
	}
	onlyInATalk = []string{
		"media_beat", "media_commit", "media_later", "media_lead", "media_proposal", "media_refused", "media_room", "media_seat",
		"screen_layers", "screen_quality", "talk_reaction", "voice_kicked", "voice_mute_state", "voice_rooms", "voice_snapshot",
		"voice_speaking", "voice_state_update", "webrtc_candidate", "webrtc_kept", "webrtc_media_state", "webrtc_offer",
	}
)

// Every event the server has, held against the list: one that is added later is
// not sent to guests until it is added here as well.
func TestGuestsAreSentOnlyWhatIsOnTheirList(t *testing.T) {
	for _, kind := range []perm.GuestKind{perm.GuestTalk, perm.GuestChat, perm.GuestPost} {
		want := slices.Clone(everywhere)
		if kind == perm.GuestTalk {
			want = append(want, onlyInATalk...)
		}
		slices.Sort(want)
		var got []string
		for _, e := range registry.All() {
			// The events are empty: they are about the channel uuid.Nil.
			if _, ok := ws.GuestEvent(visit(kind, uuid.Nil), true, e.Event); ok && !slices.Contains(got, e.Event.EventName()) {
				got = append(got, e.Event.EventName())
			}
		}
		slices.Sort(got)
		if !slices.Equal(got, want) {
			t.Errorf("a guest of a %s is sent\n%v\nwant\n%v", kind, got, want)
		}
	}
}

// The same events about another Talk: only what concerns nobody else, or was
// made for this guest, is left.
func TestNothingOfAnotherTalkReachesAGuest(t *testing.T) {
	own := []string{"voice_kicked", "voice_rooms", "voice_snapshot", "webrtc_candidate", "webrtc_offer"}
	for _, e := range registry.All() {
		name := e.Event.EventName()
		_, ok := ws.GuestEvent(visit(perm.GuestTalk, uuid.New()), true, e.Event)
		if ok != (slices.Contains(everywhere, name) || slices.Contains(own, name) || strings.HasPrefix(name, "media_")) {
			t.Errorf("%s about another Talk: sent %t", name, ok)
		}
	}
	talk, other := uuid.New(), uuid.New()
	somebody := map[uuid.UUID]ws.VoiceUser{uuid.New(): {}}
	cut, _ := ws.GuestEvent(visit(perm.GuestTalk, talk), true, ws.VoiceSnapshot{talk: somebody, other: somebody})
	if snap := cut.(ws.VoiceSnapshot); len(snap) != 1 || len(snap[talk]) != 1 {
		t.Errorf("the snapshot holds %v", snap)
	}
	cut, _ = ws.GuestEvent(visit(perm.GuestTalk, talk), true, ws.VoiceRooms{Started: map[uuid.UUID]time.Time{talk: time.Now(), other: time.Now()}})
	if started := cut.(ws.VoiceRooms).Started; len(started) != 1 || started[talk].IsZero() {
		t.Errorf("the rooms are %v", started)
	}
}

// Nobody listens or reads unseen: before the seat and after it a guest of a Talk
// is sent only what is about themselves. A chat has no seats.
func TestWithoutASeatAGuestOfATalkIsSentOnlyTheirOwnState(t *testing.T) {
	own := []string{"guest_state", "kicked", "pong", "server_info", "voice_kicked"}
	for _, e := range registry.All() {
		name := e.Event.EventName()
		if _, ok := ws.GuestEvent(visit(perm.GuestTalk, uuid.Nil), false, e.Event); ok != slices.Contains(own, name) {
			t.Errorf("%s without a seat: sent %t", name, ok)
		}
		if _, ok := ws.GuestEvent(visit(perm.GuestChat, uuid.Nil), false, e.Event); ok != slices.Contains(everywhere, name) {
			t.Errorf("%s in a chat: sent %t", name, ok)
		}
	}
}

func TestOnlyPeopleInTheTalkAreShownTypingToAGuest(t *testing.T) {
	talk := uuid.New()
	for _, inTalk := range []bool{true, false} {
		if _, ok := ws.GuestEvent(visit(perm.GuestTalk, talk), true, wire.Typing{ChannelID: talk, UserID: uuid.New(), InTalk: inTalk}); ok != inTalk {
			t.Errorf("in the Talk %t, shown %t", inTalk, ok)
		}
	}
}

func TestAGuestLearnsOfSomebodyInTheTalkOnlyNameAndPicture(t *testing.T) {
	talk, id := uuid.New(), uuid.New()
	const secret = "PLANTED"
	line := time.Now()
	u := ws.VoiceUser{JoinedAt: time.Now(), User: auth.User{ID: id, Username: secret, DisplayName: "Anna", Bio: secret, Role: auth.RoleAdmin,
		AvatarURL: "/api/media/" + id.String(), BannerURL: secret, StatusText: secret, StatusExpiresAt: &line, Presence: secret, CreatedAt: time.Now().AddDate(-1, 0, 0)}}
	for _, ev := range []events.Event{
		ws.VoiceJoin{Action: "join", ChannelID: talk, User: u},
		ws.VoiceSnapshot{talk: {id: u}},
	} {
		cut, ok := ws.GuestEvent(visit(perm.GuestTalk, talk), true, ev)
		if !ok {
			t.Fatalf("%s is not sent", ev.EventName())
		}
		raw, err := json.Marshal(cut)
		if err != nil {
			t.Fatal(err)
		}
		got := string(raw)
		if strings.Contains(got, secret) || strings.Contains(got, `"admin"`) || strings.Contains(got, u.CreatedAt.Format("2006-01")) {
			t.Errorf("%s says too much: %s", ev.EventName(), got)
		}
		if !strings.Contains(got, `"display_name":"Anna"`) || !strings.Contains(got, `"/api/guest/media/`+id.String()+`"`) {
			t.Errorf("%s says too little: %s", ev.EventName(), got)
		}
	}
}

func TestAGuestMaySendOnlyWhatIsOnTheirList(t *testing.T) {
	raw, err := os.ReadFile("../events/testdata/events.golden.json")
	if err != nil {
		t.Fatal(err)
	}
	var golden struct{ Client map[string]string }
	if err := json.Unmarshal(raw, &golden); err != nil {
		t.Fatal(err)
	}
	want := map[perm.GuestKind][]string{
		perm.GuestPost: {"ping"},
		perm.GuestChat: {"ping", "typing"},
		perm.GuestTalk: {
			"media_beat", "media_commit", "media_complain", "media_offer", "media_proof", "media_propose", "ping", "talk_reaction", "typing",
			"voice_join", "voice_leave", "voice_mute_state", "voice_speaking", "webrtc_answer", "webrtc_candidate", "webrtc_diag",
			"webrtc_layers", "webrtc_request_keyframe", "webrtc_subscribe",
		},
	}
	for kind, list := range want {
		var got []string
		for _, name := range golden.Client {
			if ws.GuestMaySend(kind, name) {
				got = append(got, name)
			}
		}
		slices.Sort(got)
		if !slices.Equal(got, list) {
			t.Errorf("a guest of a %s may send\n%v\nwant\n%v", kind, got, list)
		}
	}
	if ws.GuestMaySend("lobby", "voice_join") || ws.GuestMaySend(perm.GuestTalk, "nothing_like_it") {
		t.Error("an unknown place or event is let through")
	}
}
