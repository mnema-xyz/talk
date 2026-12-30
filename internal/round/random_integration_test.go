//go:build integration

package round

import (
	"context"
	"fmt"
	"math/rand/v2"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
)

// model is a round as plans say it goes, in plain Go and whole minutes, beside
// the one in the database.
type model struct {
	start, needed                  int
	planned                        bool
	in                             []string
	ready, reminded, ended, exists bool
	off                            int // -1: not called off
}

// lastWord is until when a call-off is news.
func (m *model) lastWord() int {
	if m.planned {
		return m.start
	}
	return m.start + 120
}

func (m *model) closes() int {
	if m.ready {
		return m.start + 120
	}
	return m.lastWord()
}

func (m *model) open(now int) bool { return m.exists && m.off < 0 && !m.ended && now < m.closes() }

func (m *model) toAll(kind string) []string {
	var out []string
	for _, who := range m.in {
		out = append(out, kind+" "+who)
	}
	return out
}

func (m *model) enough(now int) []string {
	if m.ready {
		return nil
	}
	m.ready = true
	m.reminded = m.reminded || now >= m.start-15
	return m.toAll("ready")
}

func (m *model) answer(now int, who string, in bool) []string {
	m.in = slices.DeleteFunc(m.in, func(s string) bool { return s == who })
	if in {
		m.in = append(m.in, who)
	}
	if len(m.in) < m.needed {
		return nil
	}
	if told := m.enough(now); told != nil {
		return append(told, "ready asker")
	}
	return nil
}

func (m *model) tick(now int) []string {
	switch {
	case m.ended:
	case !m.exists || m.off >= 0:
		if m.off < 0 {
			m.off = now
		}
		m.ended = true
		if !m.ready || m.off < m.lastWord() {
			return m.toAll("called_off")
		}
	case now >= m.closes():
		m.ended = true
		if !m.ready && now < m.start+120 {
			return append(m.toAll("too_few"), "too_few asker")
		}
	case m.planned && !m.reminded && now >= m.start-15:
		m.reminded = true
		if len(m.in) >= m.needed {
			return m.toAll("soon")
		}
		return []string{"missing asker"}
	}
	return nil
}

// world is one round played on both sides.
type world struct {
	*fixture
	model
	rng   *rand.Rand
	asker *auth.User
	users []*auth.User
	names map[uuid.UUID]string
	msg   uuid.UUID
	now   int
	log   []string
	count map[string]int // pushes per person
}

// step does one thing at random and returns what the model says is told.
func (w *world) step() []string {
	ctx := context.Background()
	s := w.service() // a new server each time: nothing is remembered outside the table
	defer s.Wait()
	who := w.users[w.rng.IntN(len(w.users))]
	name, in := w.names[who.ID], w.rng.IntN(4) > 0
	took := func(what string, allowed bool, err error) bool {
		w.log = append(w.log, fmt.Sprintf("%d: %s (%v)", w.now, what, err))
		if allowed = allowed && w.open(w.now); (err == nil) != allowed {
			w.t.Fatalf("allowed %t, but %v\n%s", allowed, err, strings.Join(w.log, "\n"))
		}
		return err == nil
	}
	switch pick := w.rng.IntN(100); {
	case pick < 1:
		if took("call off", true, s.CallOff(ctx, w.asker, w.text, w.msg)) {
			w.off = w.now
			return w.tick2()
		}
	case pick < 2:
		w.log = append(w.log, fmt.Sprintf("%d: delete the message", w.now))
		w.exec(`DELETE FROM messages WHERE id = $1`, w.msg)
		w.exists = false
	case pick < 5:
		if took("go ahead", len(w.in) > 0, s.GoAhead(ctx, w.asker, w.text, w.msg)) {
			w.needed = min(w.needed, len(w.in))
			return w.enough(w.now)
		}
	case pick < 30:
		d := 10 * (1 + w.rng.IntN(4))
		w.log = append(w.log, fmt.Sprintf("%d: %d minutes pass", w.now, d))
		w.pass(time.Duration(d) * time.Minute)
		w.now += d
	case pick < 60:
		w.log = append(w.log, fmt.Sprintf("%d: tick", w.now))
		w.must(s.Tick(ctx))
		return w.tick2()
	default:
		_, err := s.Answer(ctx, who, w.text, w.msg, in)
		if took(fmt.Sprintf("%s in: %t", name, in), true, err) {
			return w.answer(w.now, name, in)
		}
	}
	return nil
}

func (w *world) tick2() []string { return w.model.tick(w.now) }

// Rounds with random answers, drop-outs, call-offs, deletions, a server that
// is away for some time and a new one at every step tell exactly what the
// model says, and nobody more than three times.
func TestRandomRoundsTellWhatTheModelSays(t *testing.T) {
	f := newFixture(t)
	kinds := map[string]int{}
	for seed := range uint64(60) {
		rng := rand.New(rand.NewPCG(seed, 7))
		w := &world{fixture: f, rng: rng, asker: f.member(fmt.Sprintf("asker%d", seed)), users: f.members(4), names: map[uuid.UUID]string{}, count: map[string]int{}}
		w.names[w.asker.ID] = "asker"
		for i, u := range w.users {
			w.names[u.ID] = fmt.Sprint("m", i)
		}
		// Never a whole ten minutes, so no step falls on the edge of a rule.
		start := []int{3, 13, 23, 63, 183}[rng.IntN(5)]
		w.model = model{start: start, planned: start > 15, needed: 1 + rng.IntN(4), exists: true, off: -1}
		w.msg = f.askFor(w.asker, time.Duration(start)*time.Minute, w.needed)
		for range 40 {
			want := w.step()
			slices.Sort(want)
			got := f.told(w.names)
			if got != strings.Join(want, ", ") {
				t.Fatalf("seed %d: told %q, want %q\n%s", seed, got, strings.Join(want, ", "), strings.Join(w.log, "\n"))
			}
			for _, p := range want {
				kind, who, _ := strings.Cut(p, " ")
				kinds[kind]++
				if w.count[who]++; w.count[who] > 3 {
					t.Fatalf("seed %d: %s was told %d times\n%s", seed, who, w.count[who], strings.Join(w.log, "\n"))
				}
			}
			if t.Failed() {
				return
			}
		}
		f.exec(`DELETE FROM rounds`)
	}
	t.Logf("pushes: %v", kinds)
	for _, kind := range []string{"ready", "soon", "missing", "too_few", "called_off"} {
		if kinds[kind] < 5 {
			t.Errorf("only %d pushes %q: the steps hardly reach it", kinds[kind], kind)
		}
	}
}
