package guest

import (
	"bytes"
	"io"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
)

// solve does what a page does.
func solve(challenge string) []uint32 {
	out := make([]uint32, proofTasks)
	for task := range out {
		for !solves(challenge, byte(task), out[task]) {
			out[task]++
		}
	}
	return out
}

func TestASolvedChallengeOpensOnce(t *testing.T) {
	p := newProofs()
	now := time.Now()
	p.now = func() time.Time { return now }
	c := p.challenge()
	good := solve(c)
	wrong := append([]uint32{}, good...)
	for wrong[7] = 0; solves(c, 7, wrong[7]); wrong[7]++ {
	}
	foreign := newProofs().challenge()
	// Another first sign, whatever the challenge begins with.
	altered := "A" + c[1:]
	if altered == c {
		altered = "B" + c[1:]
	}
	for name, tc := range map[string]struct {
		challenge string
		solution  []uint32
	}{
		"one task wrong":             {c, wrong},
		"one task short":             {c, good[1:]},
		"one too many":               {c, append(append([]uint32{}, good...), 1)},
		"nothing":                    {c, nil},
		"no challenge":               {"", good},
		"of another server start":    {foreign, solve(foreign)},
		"a sign more":                {c + "A", good},
		"the solution of another":    {p.challenge(), good},
		"with another end, unsigned": {altered, solve(altered)},
	} {
		if p.accept(tc.challenge, tc.solution) {
			t.Errorf("%s was accepted", name)
		}
	}
	if !p.accept(c, good) {
		t.Fatal("the right solution was refused")
	}
	if p.accept(c, good) {
		t.Fatal("a challenge opened twice")
	}
	late := p.challenge()
	solution := solve(late)
	now = now.Add(proofLife)
	if p.accept(late, solution) {
		t.Fatal("a challenge that ran out was accepted")
	}
}

// The memory is one for everybody at the door. Whoever fills it must not shut
// the others out.
func TestAFullMemoryOfSolvedChallengesRefusesNobody(t *testing.T) {
	p := newProofs()
	now := time.Now()
	p.now = func() time.Time { return now }
	for i := range maxProofs {
		body := [proofBody]byte{byte(i), byte(i >> 8), byte(i >> 16)}
		p.used[body] = true
		p.order = append(p.order, usedProof{body, now})
	}
	c := p.challenge()
	solution := solve(c)
	if !p.accept(c, solution) {
		t.Fatal("somebody was refused because others had solved many")
	}
	if p.accept(c, solution) {
		t.Fatal("and could use the challenge twice")
	}
	if len(p.used) != maxProofs || len(p.order) != maxProofs {
		t.Fatalf("%d and %d are remembered, want %d", len(p.used), len(p.order), maxProofs)
	}
	now = now.Add(proofLife)
	c = p.challenge()
	if !p.accept(c, solve(c)) || len(p.used) != 1 || len(p.order) != 1 {
		t.Fatalf("%d and %d are remembered after all others ran out", len(p.used), len(p.order))
	}
}

func TestATicketOpensOnceWithinFiveMinutes(t *testing.T) {
	k := newTickets()
	now := time.Now()
	k.now = func() time.Time { return now }
	link, ch := uuid.New(), uuid.New()
	name := k.give(link, ch)
	if got, ok := k.take(name); !ok || got != (ticket{link: link, channel: ch}) {
		t.Fatalf("got %+v %v", got, ok)
	}
	if _, ok := k.take(name); ok {
		t.Fatal("a ticket was good twice")
	}
	late := k.give(link, ch)
	now = now.Add(ticketLife)
	if _, ok := k.take(late); ok {
		t.Fatal("a ticket was good after five minutes")
	}
	if _, ok := k.take(""); ok {
		t.Fatal("no ticket is good")
	}
	k.give(uuid.New(), ch)
	if len(k.byName) != 1 || len(k.byLink) != 1 {
		t.Fatalf("%d tickets of %d links are remembered, want the last", len(k.byName), len(k.byLink))
	}
}

// Whoever has one code can ask for tickets without end. That may cost the
// guests of this link theirs, and nobody else.
func TestTheTicketsOfOneLinkDoNotTouchAnother(t *testing.T) {
	k := newTickets()
	flooded, other, ch := uuid.New(), uuid.New(), uuid.New()
	honest, first := k.give(other, ch), k.give(flooded, ch)
	var last string
	for range 3 * maxTickets {
		last = k.give(flooded, ch)
	}
	if n := len(k.byLink[flooded]); n != maxTickets || len(k.byName) != maxTickets+1 {
		t.Fatalf("%d tickets of the link, %d in all", n, len(k.byName))
	}
	if _, ok := k.take(first); ok {
		t.Error("the first ticket of the flooded link is still good")
	}
	for name, want := range map[string]uuid.UUID{honest: other, last: flooded} {
		if got, ok := k.take(name); !ok || got.link != want {
			t.Errorf("ticket of %s: %+v %v", want, got, ok)
		}
	}
}

func TestTheShareOfALinkFillsAgainAndIsItsOwn(t *testing.T) {
	b := newLinkBudget(10, 50*time.Second)
	now := time.Now()
	b.now = func() time.Time { return now }
	one, other := uuid.New(), uuid.New()
	for i := range 10 {
		if ok, _ := b.take(one, 1); !ok {
			t.Fatalf("number %d was refused", i+1)
		}
	}
	if ok, wait := b.take(one, 1); ok || wait != 5*time.Second {
		t.Fatalf("the eleventh: %v, wait %v", ok, wait)
	}
	if ok, _ := b.take(other, 1); !ok {
		t.Fatal("another link has no share")
	}
	now = now.Add(5 * time.Second)
	if ok, _ := b.take(one, 1); !ok {
		t.Fatal("nothing came back after 5 seconds")
	}
	now = now.Add(time.Hour)
	b.take(uuid.New(), 1)
	if len(b.m) != 1 {
		t.Fatalf("%d links are remembered, want the last", len(b.m))
	}
}

func TestFilesAreCountedWhileTheyAreSent(t *testing.T) {
	a := &API{files: newLinkBudget(1000, time.Hour)}
	link := uuid.New()
	rec := httptest.NewRecorder()
	w, err := a.CountFiles(rec, link)
	if err != nil {
		t.Fatal(err)
	}
	// io.Copy takes the shortest way it finds; it must not be one around the count.
	if _, err := io.CopyBuffer(w, onlyReader{strings.NewReader(strings.Repeat("x", 5000))}, make([]byte, 100)); err == nil {
		t.Fatal("5000 bytes went through a share of 1000")
	}
	if n := rec.Body.Len(); n < 900 || n > 1000 {
		t.Fatalf("%d bytes were sent", n)
	}
	if n, err := io.Copy(w, bytes.NewReader(make([]byte, 500))); err == nil {
		t.Fatalf("%d more bytes went through", n)
	}
	if _, err := a.CountFiles(rec, uuid.New()); err != nil {
		t.Fatalf("another link: %v", err)
	}
}

type onlyReader struct{ io.Reader }

func TestANameInUseGetsANumber(t *testing.T) {
	taken := func(names ...string) map[string]bool {
		out := map[string]bool{}
		for _, n := range names {
			out[httpx.NameSkeleton(n)] = true
		}
		return out
	}
	long := strings.Repeat("é", auth.MaxDisplayNameLen)
	for name, tc := range map[string]struct {
		name, want string
		taken      map[string]bool
	}{
		"free":            {"Max", "Max", taken("Mia")},
		"taken":           {"Max", "Max 2", taken("Max")},
		"other case":      {"MAX", "MAX 2", taken("max")},
		"a look-alike":    {"Мах", "Мах 2", taken("max")}, // Cyrillic letters
		"the second too":  {"Max", "Max 3", taken("Max", "Max 2")},
		"no room for one": {long, strings.Repeat("é", auth.MaxDisplayNameLen-2) + " 2", taken(long)},
	} {
		if got := freeName(tc.name, tc.taken); got != tc.want {
			t.Errorf("%s: %q, want %q", name, got, tc.want)
		}
	}
}

func TestSomeNamesNobodyComesInWith(t *testing.T) {
	for _, name := range []string{"", "  ", "System", "Mnema Talk", "S y s t e m", "a\nb", strings.Repeat("x", 25), "\u200b",
		"everyone", "@everyone", "@Here", "h\u0435re"} {
		if got, err := guestName(name); err == nil {
			t.Errorf("%q came in as %q", name, got)
		}
	}
	if got, err := guestName("  Max "); err != nil || got != "Max" {
		t.Errorf("Max: %q %v", got, err)
	}
}
