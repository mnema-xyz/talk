package secretbox

import (
	"errors"
	"strings"
	"testing"
)

func TestSealOpenWithDataKey(t *testing.T) {
	b := &Box{DataKey: "data-key-0123456789abcdef"}
	s, err := b.Seal("p", "row1", "whsec_abc")
	if err != nil || !strings.HasPrefix(s, Prefix) || strings.Contains(s, "whsec_abc") {
		t.Fatalf("seal: %q %v", s, err)
	}
	got, stale, err := b.Open("p", "row1", s)
	if err != nil || got != "whsec_abc" || stale {
		t.Fatalf("open: %q %v %v", got, stale, err)
	}
}

// Without DATA_KEY nothing is sealed: a JWT_SECRET-derived key would make a
// session-secret rotation destroy these secrets.
func TestWithoutDataKeyValuesStayPlain(t *testing.T) {
	for _, b := range []*Box{nil, {}} {
		s, err := b.Seal("p", "r", "whsec_abc")
		if err != nil || s != "whsec_abc" {
			t.Fatalf("seal: %q %v", s, err)
		}
		got, stale, err := b.Open("p", "r", s)
		if err != nil || got != "whsec_abc" || stale {
			t.Fatalf("open: %q %v %v", got, stale, err)
		}
	}
}

func TestOpenKeepsUnsealedValuesReadable(t *testing.T) {
	b := &Box{DataKey: "k"}
	got, stale, err := b.Open("p", "row1", "whsec_legacy")
	if err != nil || got != "whsec_legacy" || !stale {
		t.Fatalf("legacy: %q %v %v", got, stale, err)
	}
}

func TestOpenBindsPurposeAndOwner(t *testing.T) {
	b := &Box{DataKey: "k"}
	s, _ := b.Seal("p", "row1", "x")
	for _, c := range [][2]string{{"p", "row2"}, {"q", "row1"}} {
		if _, _, err := b.Open(c[0], c[1], s); !errors.Is(err, ErrUnreadable) {
			t.Fatalf("%v opened: %v", c, err)
		}
	}
}

func TestDataKeyRotationAndMoves(t *testing.T) {
	one := &Box{DataKey: "data-key-one"}
	underKey, _ := one.Seal("p", "r", "v")

	rotated := &Box{DataKey: "data-key-two"}
	if _, _, err := rotated.Open("p", "r", underKey); !errors.Is(err, ErrUnreadable) {
		t.Fatalf("without previous: %v", err)
	}
	rotated.DataKeyPrevious = "data-key-one"
	if got, stale, err := rotated.Open("p", "r", underKey); err != nil || got != "v" || !stale {
		t.Fatalf("with previous: %q %v %v", got, stale, err)
	}

	// Removing DATA_KEY, with it as previous, is the way back to plain values.
	back := &Box{DataKeyPrevious: "data-key-one"}
	if got, stale, err := back.Open("p", "r", underKey); err != nil || got != "v" || !stale {
		t.Fatalf("way back: %q %v %v", got, stale, err)
	}
	if s, _ := back.Seal("p", "r", "v"); s != "v" {
		t.Fatalf("way back stores %q", s)
	}
}

// A sealed value with no DATA_KEY configured at all is unreadable, never
// opened with anything derived from another secret.
func TestSealedValueWithoutAnyKeyIsUnreadable(t *testing.T) {
	s, _ := (&Box{DataKey: "k"}).Seal("p", "r", "v")
	if _, _, err := (&Box{}).Open("p", "r", s); !errors.Is(err, ErrUnreadable) {
		t.Fatalf("opened without a key: %v", err)
	}
}
