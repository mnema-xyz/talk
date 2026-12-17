package secretbox

import (
	"errors"
	"strings"
	"testing"
)

func TestSealOpenWithoutDataKey(t *testing.T) {
	b := &Box{Secret: "session-secret-0123456789abcdef"}
	s, err := b.Seal("p", "row1", "whsec_abc")
	if err != nil || !strings.HasPrefix(s, Prefix) || strings.Contains(s, "whsec_abc") {
		t.Fatalf("seal: %q %v", s, err)
	}
	got, stale, err := b.Open("p", "row1", s)
	if err != nil || got != "whsec_abc" || stale {
		t.Fatalf("open: %q %v %v", got, stale, err)
	}
}

func TestOpenKeepsUnsealedValuesReadable(t *testing.T) {
	b := &Box{Secret: "s"}
	got, stale, err := b.Open("p", "row1", "whsec_legacy")
	if err != nil || got != "whsec_legacy" || !stale {
		t.Fatalf("legacy: %q %v %v", got, stale, err)
	}
}

func TestOpenBindsPurposeAndOwner(t *testing.T) {
	b := &Box{Secret: "s"}
	s, _ := b.Seal("p", "row1", "x")
	for _, c := range [][2]string{{"p", "row2"}, {"q", "row1"}} {
		if _, _, err := b.Open(c[0], c[1], s); !errors.Is(err, ErrUnreadable) {
			t.Fatalf("%v opened: %v", c, err)
		}
	}
}

func TestDataKeyRotationAndMoves(t *testing.T) {
	session := &Box{Secret: "session"}
	underSession, _ := session.Seal("p", "r", "v")

	// Adding DATA_KEY: the session-sealed value stays readable, and is stale.
	withKey := &Box{Secret: "session", DataKey: "data-key-one"}
	got, stale, err := withKey.Open("p", "r", underSession)
	if err != nil || got != "v" || !stale {
		t.Fatalf("move to DATA_KEY: %q %v %v", got, stale, err)
	}
	underKey, _ := withKey.Seal("p", "r", "v")
	if _, stale, err := withKey.Open("p", "r", underKey); err != nil || stale {
		t.Fatalf("current key: %v %v", stale, err)
	}

	// Rotating DATA_KEY needs DATA_KEY_PREVIOUS.
	rotated := &Box{Secret: "session", DataKey: "data-key-two"}
	if _, _, err := rotated.Open("p", "r", underKey); !errors.Is(err, ErrUnreadable) {
		t.Fatalf("without previous: %v", err)
	}
	rotated.DataKeyPrevious = "data-key-one"
	if got, stale, err := rotated.Open("p", "r", underKey); err != nil || got != "v" || !stale {
		t.Fatalf("with previous: %q %v %v", got, stale, err)
	}

	// Removing DATA_KEY again, with it as previous, is the way back.
	back := &Box{Secret: "session", DataKeyPrevious: "data-key-one"}
	if got, stale, err := back.Open("p", "r", underKey); err != nil || got != "v" || !stale {
		t.Fatalf("way back: %q %v %v", got, stale, err)
	}

	// A rotated session secret still reads through JWT_SECRET_PREVIOUS.
	newSession := &Box{Secret: "session2", PreviousSecret: "session"}
	if got, _, err := newSession.Open("p", "r", underSession); err != nil || got != "v" {
		t.Fatalf("previous session secret: %q %v", got, err)
	}
}

func TestZeroBoxCannotSeal(t *testing.T) {
	var nilBox *Box
	for _, b := range []*Box{nilBox, {}} {
		if _, err := b.Seal("p", "r", "v"); err == nil {
			t.Fatal("sealed without any key")
		}
	}
}
