package push

import (
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestBuildTalkNoticeTextsAndPreviewOff(t *testing.T) {
	ch := uuid.New()
	at := time.Date(2026, 12, 25, 19, 0, 0, 0, time.UTC)
	mk := func(names ...string) TalkNotice {
		people := make([]TalkNoticePerson, len(names))
		for i, name := range names {
			people[i] = TalkNoticePerson{DisplayName: name, Username: "user"}
		}
		return TalkNotice{ChannelID: ch, ChannelName: "Lounge", ChannelSlug: "lounge", Names: people, At: at}
	}

	cases := []struct {
		locale  string
		preview bool
		n       TalkNotice
		title   string
		body    string
	}{
		{"de", true, mk("Anna"), "Lounge", "„Anna“ ist im Talk."},
		{"de", true, mk("Anna", "Ben"), "Lounge", "„Anna“ und „Ben“ sind im Talk."},
		{"de", true, mk("Anna", "Ben", "Cara"), "Lounge", "„Anna“, „Ben“ und 1 weiteres Mitglied sind im Talk."},
		{"de", true, mk("Anna", "Ben", "Cara", "Dan", "Eva"), "Lounge", "„Anna“, „Ben“ und 3 weitere sind im Talk."},
		{"de", false, mk("Anna"), "Test Community", "Jemand wartet in einem Talk."},
		{"en", true, mk("Anna"), "Lounge", "“Anna” is in the Talk."},
		{"en", true, mk("Anna", "Ben"), "Lounge", "“Anna” and “Ben” are in the Talk."},
		{"en", true, mk("Anna", "Ben", "Cara"), "Lounge", "“Anna”, “Ben” and 1 more are in the Talk."},
		{"en", true, mk("Anna", "Ben", "Cara", "Dan", "Eva"), "Lounge", "“Anna”, “Ben” and 3 more are in the Talk."},
		{"en", false, mk("Anna"), "Test Community", "Somebody is waiting in a Talk."},
	}
	for _, tc := range cases {
		p := buildTalkNotice(tc.n, tc.locale, tc.preview, "Test Community")
		if p.Type != typeMessage || p.ChannelID == nil || *p.ChannelID != ch || p.MessageID != nil || p.ParentID != nil {
			t.Fatalf("%s/%v shape: %+v", tc.locale, tc.preview, p)
		}
		if p.Title != tc.title || p.Body != tc.body {
			t.Errorf("%s/%v: got (%q, %q), want (%q, %q)", tc.locale, tc.preview, p.Title, p.Body, tc.title, tc.body)
		}
		if !tc.preview && p.ChannelSlug != "" {
			t.Errorf("preview off leaked ChannelSlug %q", p.ChannelSlug)
		}
		if tc.preview && p.ChannelSlug != "lounge" {
			t.Errorf("preview on missing ChannelSlug: %q", p.ChannelSlug)
		}
	}
}

func TestBuildTalkNoticeStripsEveryQuotationMark(t *testing.T) {
	ch := uuid.New()
	n := TalkNotice{
		ChannelID:   ch,
		ChannelName: "Lounge",
		Names: []TalkNoticePerson{
			{DisplayName: `„Anna"“'«»` + "`「」″", Username: "anna"},
			{DisplayName: `„“"'«»`, Username: "ben"},
		},
		At: time.Now(),
	}
	p := buildTalkNotice(n, "de", true, "Community")
	if want := "„Anna“ und „ben“ sind im Talk."; p.Body != want {
		t.Fatalf("got %q, want %q", p.Body, want)
	}
	if strings.Count(p.Body, "„") != 2 || strings.Count(p.Body, "“") != 2 {
		t.Fatalf("extra quotation marks left in %q", p.Body)
	}
}
