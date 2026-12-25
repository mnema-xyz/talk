package groupline

import (
	"fmt"
	"os"
	"strconv"
	"testing"
	"time"
)

// Random lives of a Talk of honest members on a server that is honest too:
// pages reload, connections drop or die, pages freeze, members leave and come,
// the server restarts. When it is quiet again all are in one group.
//
// GROUP_LIVES=2000 runs more of them.

func livesPerPart() uint64 {
	if n, err := strconv.ParseUint(os.Getenv("GROUP_LIVES"), 10, 32); err == nil {
		return n / 4
	}
	return 40
}

func TestHonestMembersAlwaysEndUpInOneGroup(t *testing.T) {
	for _, n := range []int{3, 10} {
		for part := range uint64(4) {
			t.Run(fmt.Sprint(n, " members, part ", part+1), func(t *testing.T) {
				t.Parallel()
				for i := range livesPerPart() {
					seed := i*4 + part
					s := settled(t, seed, manyMembers(n)...)
					if seed%2 == 1 {
						s.slow()
					}
					s.live(3*time.Minute, max(600*time.Millisecond, 64*time.Second/time.Duration(8*n)))
					s.watch(75 * time.Second) // the last dead link is noticed after 60
					atMost(t, fmt.Sprintf("seed %d: members who are there apart at a stretch", seed), s.longest, 25*time.Second)
					s.checkTogether(seed)
				}
			})
		}
	}
}

// slow makes one leg in ten slow and a few very slow.
func (s *sim) slow() {
	usual, slow, verySlow := s.between(3*time.Millisecond, 150*time.Millisecond), s.between(150*time.Millisecond, 1500*time.Millisecond), s.between(1500*time.Millisecond, 6*time.Second)
	s.delay = func() time.Duration {
		switch x := s.r.Float64(); {
		case x < 0.015:
			return verySlow()
		case x < 0.115:
			return slow()
		}
		return usual()
	}
}

func (s *sim) checkTogether(seed uint64) {
	s.t.Helper()
	quiet := 0
	for range 60 { // on slow links somebody can be late at any one moment
		if s.run(500 * time.Millisecond); s.hear(s.names()...) {
			quiet++
		}
	}
	if quiet == 0 || s.line == nil {
		s.t.Fatalf("seed %d: the members did not come together", seed)
	}
	if s.demanded > 0 {
		s.t.Errorf("seed %d: the server asked for %d new keys that an honest page would not have taken", seed, s.demanded)
	}
	if names := len(s.line.names); names != len(s.pages) {
		s.t.Errorf("seed %d: %d members in the group, %d in the Talk", seed, names, len(s.pages))
	}
}

// watch lets time pass and notes for how long at a stretch the members who have been there for a while do not all hear each other.
func (s *sim) watch(d time.Duration) {
	const step = 250 * time.Millisecond
	for end := s.now.Add(d); s.now.Before(end); {
		s.run(min(step, end.Sub(s.now)))
		var there []string
		for _, name := range s.names() {
			if p := s.pages[name]; p.link != nil && !p.link.cut && !p.asleep() && s.now.Sub(later(p.since, p.frozen)) > 15*time.Second {
				there = append(there, name)
			}
		}
		if s.hear(there...) {
			s.apartFor = 0
		} else {
			s.apartFor += step
		}
		s.longest = max(s.longest, s.apartFor)
	}
}

func (s *sim) live(d, pace time.Duration) {
	all := s.names()
	for end := s.now.Add(d); s.now.Before(end); s.watch(time.Duration(s.r.ExpFloat64() * float64(pace))) {
		here := s.names()
		if len(here) == 0 {
			s.open(all[0], 0)
			continue
		}
		s.happens(all, here[s.r.IntN(len(here))])
	}
}

// happens lets one thing happen, mostly to one member.
func (s *sim) happens(all []string, name string) {
	p := s.pages[name]
	switch x := s.r.IntN(100); {
	case x < 30:
		s.open(name, s.between(300*time.Millisecond, 3*time.Second)())
	case x < 45 && p.link != nil && !p.link.cut:
		p.gap([]time.Duration{300 * time.Millisecond, time.Second, 3 * time.Second, 10 * time.Second, 28 * time.Second, 33 * time.Second}[s.r.IntN(6)])
	case x < 51 && p.link != nil && !p.link.cut:
		s.cut(name)
		s.after(s.between(12500*time.Millisecond, 40*time.Second)(), p.connect)
	case x < 64 && len(s.pages) > 1:
		s.leave(name)
	case x < 85:
		if m := all[s.r.IntN(len(all))]; s.pages[m] == nil {
			s.open(m, s.between(200*time.Millisecond, 1500*time.Millisecond)())
		}
	case x < 93 && !p.asleep():
		p.freeze(s.between(2*time.Second, 25*time.Second)())
	case x >= 97 && s.line != nil:
		s.restart(s.between(500*time.Millisecond, 6*time.Second)())
	}
}
