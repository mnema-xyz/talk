package groupline

import (
	"fmt"
	"testing"
	"time"
)

// Guests come over a link, and one person can bring ten of them. What takes two
// members who help each other must not become possible for one person with a link.

func (s *sim) guests(n int, link string) (names []string) {
	for i := range n {
		name := fmt.Sprintf("guest %02d", i+1)
		names = append(names, name)
		s.open(name, time.Duration(i)*50*time.Millisecond).habits.guest = link
	}
	return names
}

// withGuests is a Talk of these members, and ten guests of one link who are all in.
func withGuests(t *testing.T, seed uint64, members ...string) (*sim, []string) {
	t.Helper()
	s := settled(t, seed, members...)
	guests := s.guests(10, "a link")
	s.run(20 * time.Second)
	if !s.hear(with(members, guests...)...) {
		t.Fatal("the guests did not come in")
	}
	return s, guests
}

func (s *sim) turnHostile(guests []string, habit string) {
	for _, g := range guests {
		switch p := s.pages[g]; habit {
		case "do nothing":
			p.habits.act = func(p *simPage) bool { return true }
		case "spoil every welcome":
			p.habits.shape = func(_ *simPage, st *treeState) { st.cannot = func(m string) bool { return m == "nora" } }
		}
	}
}

var guestHabits = []string{"do nothing", "spoil every welcome"}

// 15 seconds is the limit in each of these.
func TestGuestsWhoHelpEachOtherDoNotKeepAMemberOut(t *testing.T) {
	for _, habit := range guestHabits {
		for name, mia := range map[string]func(s *sim){
			"beside a member whose tab sleeps": func(s *sim) { s.pages["mia"].freeze(time.Hour) },
			"beside a member who does nothing": func(s *sim) { s.pages["mia"].habits.act = func(*simPage) bool { return true } },
		} {
			for _, delay := range []time.Duration{50 * time.Millisecond, 300 * time.Millisecond, time.Second} {
				t.Run(fmt.Sprint(name, ", they ", habit, ", ", delay), func(t *testing.T) {
					t.Parallel()
					worst := time.Duration(0)
					for seed := range uint64(20) {
						s, guests := withGuests(t, seed, "mia")
						s.delay = s.between(delay*9/10, delay*11/10)
						s.turnHostile(guests, habit)
						mia(s)
						s.run(time.Duration(seed) * 500 * time.Millisecond)
						s.open("nora", 0)
						took := s.until(3*time.Minute, func() bool { return s.pages["nora"].seals() != nil })
						worst = max(worst, took)
					}
					t.Logf("nora has a key after %v at most", worst)
					atMost(t, "until the new member has a key", worst, 15*time.Second)
				})
			}
		}
	}
}

// Nothing is wrong here but slow links, or a page that answers nothing for 4 seconds.
func TestAHealthyGroupIsNotGivenUpForAMemberWhoComes(t *testing.T) {
	for name, happens := range map[string]func(s *sim, guests []string){
		"with nothing else":              func(*sim, []string) {},
		"while the only member is stuck": func(s *sim, _ []string) { s.pages["mia"].freeze(4 * time.Second) },
		"and is stuck herself": func(s *sim, _ []string) {
			s.after(100*time.Millisecond, func() { s.pages["nora"].freeze(4 * time.Second) })
		},
		"after the last member left": func(s *sim, _ []string) { s.leave("mia") },
		"after that, and is stuck": func(s *sim, _ []string) {
			s.leave("mia")
			s.after(100*time.Millisecond, func() { s.pages["nora"].freeze(4 * time.Second) })
		},
		"while the connection of one dropped": func(s *sim, _ []string) { s.pages["mia"].gap(8 * time.Second) },
	} {
		for _, delay := range []time.Duration{50 * time.Millisecond, 300 * time.Millisecond, time.Second} {
			t.Run(fmt.Sprint(name, ", ", delay), func(t *testing.T) {
				t.Parallel()
				worst, given := time.Duration(0), 0
				for seed := range uint64(20) {
					s, guests := withGuests(t, seed, "mia")
					s.delay = s.between(delay*9/10, delay*11/10)
					s.run(time.Duration(seed) * 250 * time.Millisecond) // the last ping was some time ago
					s.open("nora", 0)
					happens(s, guests)
					worst = max(worst, s.until(time.Minute, func() bool { return s.pages["nora"].seals() != nil }))
					s.run(20 * time.Second)
					given += int(s.line.GivenUp)
				}
				t.Logf("given up %d times in 20 Talks, nora has a key after %v at most", given, worst)
				if given > 0 {
					t.Errorf("a healthy group was given up %d times", given)
				}
			})
		}
	}
}

// every lets a page do something again and again, and nothing by itself.
func (p *simPage) every(d time.Duration, does func()) {
	p.habits.act = func(*simPage) bool { return true }
	p.sim.after(d, func() {
		if p.closed {
			return
		}
		if p.link != nil && p.told {
			does()
		}
		p.every(d, does)
	})
}

// Each time is a new key for everybody. She founds the new group, lets everybody
// in, and says a second later that she does not hold it; whoever lets her in
// again hears that she cannot follow. A member can cause as many keys by asking.
func TestOneMemberCanSeldomEndTheGroupBesideOneWhoSleeps(t *testing.T) {
	for minutes, most := range map[int]uint64{1: 9, 10: 45} {
		s, guests := withGuests(t, 1, "mia")
		s.pages["mia"].freeze(24 * time.Hour)
		for _, g := range guests {
			s.pages[g].habits.shape = func(_ *simPage, st *treeState) { st.cannot = func(m string) bool { return m == "mallory" } }
		}
		s.run(10 * time.Second)
		p := s.open("mallory", 0)
		var again func()
		again = func() {
			if p.link != nil && p.online() && s.line.maker == user("mallory") {
				p.drops()
				p.send(KindOffer, Offer{Package: p.newPackage()})
			}
			s.after(time.Second, again)
		}
		again()
		s.taken = 0
		longest := s.apart(time.Duration(minutes)*time.Minute, guests...)
		t.Logf("given up %d times in %d minutes, %d new keys, the guests apart for %v at most", s.line.GivenUp, minutes, s.taken, longest)
		if s.line.GivenUp > most {
			t.Errorf("given up %d times in %d minutes, want at most %d", s.line.GivenUp, minutes, most)
		}
	}
}

// Whatever ten guests do, the group of a member who is awake stays, and she hears who comes in.
func TestTenHostileGuestsDoNotCostAMemberHerGroup(t *testing.T) {
	for name, does := range map[string]func(p *simPage){
		"complain about every commit": func(p *simPage) {
			p.send(KindComplain, Complain{Number: p.view.place.Number})
			p.send(KindOffer, Offer{Package: p.newPackage()})
		},
		"never prove a state": func(*simPage) {},
		"ask again and again": func(p *simPage) { p.send(KindOffer, Offer{Package: p.newPackage()}) },
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			for seed := range uint64(3) {
				s, guests := withGuests(t, seed, "mia", "ben")
				s.leave("ben")
				s.run(5 * time.Second)
				for _, g := range guests {
					p := s.pages[g]
					p.every(500*time.Millisecond, func() { does(p) })
				}
				s.taken = 0
				s.run(5 * time.Minute)
				t.Logf("%d new keys in 5 minutes, given up %d times", s.taken, s.line.GivenUp)
				if s.line.GivenUp > 0 || s.taken > 35 {
					t.Errorf("%d new keys, given up %d times", s.taken, s.line.GivenUp)
				}
				s.open("nora", 0)
				atMost(t, "until a member who comes and mia hear each other", s.until(20*time.Second, func() bool { return s.hear("mia", "nora") }), 1500*time.Millisecond)
			}
		})
	}
}

// All of them come back at once, as after every update.
func TestHonestGuestsAreBackTogetherAfterARestart(t *testing.T) {
	for seed := range uint64(10) {
		s, guests := withGuests(t, seed, "mia", "ben")
		s.restart(2 * time.Second)
		s.run(3 * time.Second)
		atMost(t, "until all hear each other", s.until(time.Minute, func() bool { return s.hear(with(guests, "mia", "ben")...) }), 6*time.Second)
	}
}
