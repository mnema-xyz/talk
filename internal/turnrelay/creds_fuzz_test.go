package turnrelay

import (
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// FuzzParseUsername checks the TURN username parser never panics, refuses
// with one error and no partial result, and accepts only "<expiry>:<member
// id>" or "<expiry>:<member id>:<token version>:<session id>" with an expiry
// after the epoch, which reads back the same when it is written the way mint
// and mintForSession write it.
func FuzzParseUsername(f *testing.F) {
	const id = "0b5c1e7a-52d1-4c53-9d3a-8f0e6f1f2a44"
	for _, s := range []string{
		"1800003600:" + id, "", "x", "1:2", "abc:" + id, "0:" + id, "-5:" + id, "+7:" + id,
		"9223372036854775807:" + id, "9223372036854775808:" + id, "1800003600:" + id + ":x",
		"1800003600:" + id + ":3:" + id, "1800003600:" + id + ":0:", "1800003600:" + id + ":-1:" + id,
		"1800003600:" + id + ":01:" + id, "1800003600:" + id + ":3:" + strings.ToUpper(id),
		"1800003600:" + strings.ReplaceAll(id, "-", ""), "1800003600:{" + id + "}", "1800003600:urn:uuid:" + id, ":" + id, "1800003600:",
	} {
		f.Add(s)
	}
	a, err := newAuthority(testSecret)
	if err != nil {
		f.Fatal(err)
	}
	f.Fuzz(func(t *testing.T, username string) {
		c, err := parseUsername(username)
		if err != nil {
			if err != errMalformed || c.user != uuid.Nil || !c.expires.IsZero() || c.session != nil {
				t.Fatalf("parseUsername(%q) = %+v %v", username, c, err)
			}
			return
		}
		if !strings.Contains(username, ":") || c.expires.Unix() <= 0 {
			t.Fatalf("parseUsername(%q) accepted with expiry %v", username, c.expires)
		}
		canonical := strconv.FormatInt(c.expires.Unix(), 10) + ":" + c.user.String()
		if c.session != nil {
			canonical += ":" + strconv.Itoa(c.session.TokenVersion) + ":" + c.session.ID
		}
		again, err := parseUsername(canonical)
		if err != nil || again.user != c.user || !again.expires.Equal(c.expires) || (again.session == nil) != (c.session == nil) ||
			(c.session != nil && *again.session != *c.session) {
			t.Fatalf("%q read as %q, which reads back as %+v %v", username, canonical, again, err)
		}
		if _, err := a.check(username, c.expires); err != errExpired {
			t.Fatalf("check(%q) at its expiry: %v, want expired", username, err)
		}
		if got, err := a.check(username, c.expires.Add(-time.Second)); err != nil || got.user != c.user {
			t.Fatalf("check(%q) a second before its expiry: %+v %v", username, got, err)
		}
	})
}
