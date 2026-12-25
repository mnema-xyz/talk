package groupline

import (
	"fmt"
	"maps"
	"slices"
	"testing"
	"time"
)

// What an accident or a hostile member can do to a Talk, run against the real
// Line (sim_test.go). The first four things a lying server could do concern the
// pages alone (rule 8) and are tested in the web app.

// each runs one case on ten seeds, in a large Talk on two, and the sizes side by side.
func each(t *testing.T, sizes []int, run func(t *testing.T, seed uint64, members []string)) {
	for _, n := range sizes {
		t.Run(fmt.Sprint(n, " members"), func(t *testing.T) {
			t.Parallel()
			seeds := uint64(10)
			if n > 20 {
				seeds = 2
			}
			for seed := range seeds {
				run(t, seed, manyMembers(n))
			}
		})
	}
}

func atMost(t *testing.T, what string, got, want time.Duration) {
	t.Helper()
	if got > want {
		t.Errorf("%s: %v, want at most %v", what, got, want)
	}
}

func spoilsEverybody(p *simPage, st *treeState) {
	st.cannot = func(m string) bool { return m != p.name }
}

func with(members []string, more ...string) []string {
	return append(append([]string{}, members...), more...)
}

func TestCommitsNobodyCanFollowDoNotKeepAnHonestNewcomerOut(t *testing.T) {
	each(t, []int{2, 3, 10}, func(t *testing.T, seed uint64, members []string) {
		s := settled(t, seed, members...)
		s.pages[members[0]].habits.shape = spoilsEverybody
		s.open("newcomer", 0)
		honest := with(members[1:], "newcomer")
		atMost(t, "until all honest hear each other", s.until(20*time.Second, func() bool { return s.hear(honest...) }), 1500*time.Millisecond)
	})
}

func TestWelcomesNobodyCanUseDoNotKeepAnHonestNewcomerOut(t *testing.T) {
	each(t, []int{2, 3, 10}, func(t *testing.T, seed uint64, members []string) {
		s := settled(t, seed, members...)
		s.pages[members[0]].habits.shape = func(_ *simPage, st *treeState) { st.cannot = func(m string) bool { return m == "newcomer" } }
		s.open("newcomer", 0)
		honest := with(members[1:], "newcomer")
		atMost(t, "until all honest hear each other", s.until(20*time.Second, func() bool { return s.hear(honest...) }), 1500*time.Millisecond)
	})
}

// A page that founds a group and says at once that it does not hold it, always before anybody else may found one.
func TestAFounderThatLeavesItsGroupAtOnceKeepsNobodyOut(t *testing.T) {
	for _, every := range []time.Duration{300 * time.Millisecond, time.Second, 2 * time.Second, 4 * time.Second} {
		t.Run(fmt.Sprint("every ", every), func(t *testing.T) {
			t.Parallel()
			for seed := range uint64(10) {
				s := newSim(t, seed)
				s.open("mallory", 0).habits.act = func(*simPage) bool { return true }
				honest := []string{"ben", "cleo", "dora"}
				for i, m := range honest {
					s.after(time.Duration(i+1)*500*time.Millisecond, func() { s.open(m, 0) })
				}
				s.run(100 * time.Millisecond)
				s.refounds(s.pages["mallory"], every)
				s.run(1500 * time.Millisecond)
				atMost(t, "until all honest hear each other", s.until(3*time.Minute, func() bool { return s.hear(honest...) }), 5*time.Second)
			}
		})
	}
}

func (s *sim) refounds(p *simPage, every time.Duration) {
	s.after(every, func() { s.refounds(p, every) })
	if p.told && p.view.place.Number == 0 && p.leads() {
		s.seq++
		p.send(KindCommit, Commit{Next: proof(fmt.Sprint("nobody holds it ", s.seq))})
		p.send(KindOffer, Offer{Package: p.newPackage()})
	}
}

// A lead that leaves its work undone, or hides that behind empty commits.
func TestWorkTheLeadLeavesUndoneIsDoneAfterFiveSeconds(t *testing.T) {
	for name, idle := range map[string]func(*simPage) bool{
		"does nothing": func(p *simPage) bool { return p.leads() },
		"commits without work": func(p *simPage) bool {
			if p.leads() && p.online() {
				p.sim.seq++
				st := &treeState{id: fmt.Sprint("state ", p.sim.seq), leaves: p.state.leaves}
				st.proof = proof(st.id)
				p.sendCommit(Commit{Base: &Claim{Run: p.run, Number: p.number, Proof: p.state.proof}, Next: st.proof, Commit: []byte(st.id)}, st)
			}
			return p.leads()
		},
	} {
		t.Run(name, func(t *testing.T) {
			each(t, []int{3, 10}, func(t *testing.T, seed uint64, members []string) {
				s := settled(t, seed, members...)
				s.pages[members[0]].habits.act = idle
				gone := members[len(members)-1]
				s.leave(gone)
				atMost(t, "the key of who left is in use", s.until(20*time.Second, func() bool { return !s.uses(gone) }), 6200*time.Millisecond)
			})
		})
	}
}

func TestManyUnreachableLeadsAreNotWaitedForOneByOne(t *testing.T) {
	for _, dead := range []int{6, 12} {
		t.Run(fmt.Sprint(dead, " of 40"), func(t *testing.T) {
			t.Parallel()
			for seed := range uint64(2) {
				members := manyMembers(40)
				s := settled(t, seed, members...)
				for _, m := range members[:dead] {
					s.cut(m)
				}
				s.run(200 * time.Millisecond)
				s.leave("member 040")
				here := s.pages["member 030"]
				used := s.until(20*time.Second, func() bool { _, in := here.state.leaves["member 040"]; return !in })
				atMost(t, "the key of who left is in use", used, 6500*time.Millisecond)
			}
		})
	}
}

func TestANewcomerGetsInOnVerySlowLinks(t *testing.T) {
	each(t, []int{3}, func(t *testing.T, seed uint64, members []string) {
		s := settled(t, seed, members...)
		s.delay = s.between(2600*time.Millisecond, 3200*time.Millisecond)
		s.open("newcomer", 0)
		atMost(t, "until the newcomer has a key", s.until(40*time.Second, func() bool { return s.pages["newcomer"].seals() != nil }), 16*time.Second)
	})
}

func TestAPackageNobodyCanLetInCostsTheGroupNothing(t *testing.T) {
	each(t, []int{3, 10}, func(t *testing.T, seed uint64, members []string) {
		s := settled(t, seed, members...)
		s.voids = 0
		p := s.open("newcomer", 0)
		p.habits.junk = true
		s.run(12 * time.Second)
		if len(s.line.seatOf(user("newcomer")).pkg) > 0 && s.now.Sub(s.line.seatOf(user("newcomer")).waits) > VainAfter+time.Second {
			t.Error("the package still waits")
		}
		atMost(t, "the others apart", s.apart(time.Minute, members...), 0)
		if s.voids > 0 {
			t.Errorf("the group was given up %d times", s.voids)
		}
		p.habits.junk = false
		atMost(t, "until it is in with a good package", s.until(40*time.Second, func() bool { return s.hear(with(members, "newcomer")...) }), 26*time.Second)
	})
}

func TestAMemberThatNeverManagesToFollowCostsFewNewKeys(t *testing.T) {
	each(t, []int{3, 20}, func(t *testing.T, seed uint64, members []string) {
		s := settled(t, seed, members...)
		never := members[len(members)-1]
		for _, m := range members {
			s.pages[m].habits.shape = func(p *simPage, st *treeState) {
				st.cannot = func(m string) bool { return m == never && p.name != never }
			}
		}
		s.leave(members[1])
		s.taken = 0
		rest := with(members[:1], members[2:len(members)-1]...)
		atMost(t, "the others apart", s.apart(time.Minute, rest...), 400*time.Millisecond)
		if s.taken > 9 {
			t.Errorf("%d new keys in a minute", s.taken)
		}
	})
}

func TestTheKeyOfWhoLeavesDuringARestartIsNeverUsedAgain(t *testing.T) {
	for _, restarts := range []int{1, 3, 6} {
		t.Run(fmt.Sprint(restarts, " restarts"), func(t *testing.T) {
			each(t, []int{3, 10}, func(t *testing.T, seed uint64, members []string) {
				s, gone := settled(t, seed, members...), members[0]
				for i := range restarts {
					s.after(time.Duration(i)*25*time.Second, func() { s.restart(2 * time.Second) })
				}
				s.run(300 * time.Millisecond)
				s.leave(gone)
				for end := s.now.Add(time.Duration(restarts) * 25 * time.Second); s.now.Before(end); {
					if s.run(50 * time.Millisecond); s.uses(gone) {
						t.Fatal("it is in use")
					}
				}
				if !s.hear(members[1:]...) {
					t.Error("the others did not come together")
				}
			})
		})
	}
}

func TestTheGroupFromBeforeARemovalDoesNotComeBackWithACrash(t *testing.T) {
	each(t, []int{3, 10}, func(t *testing.T, seed uint64, members []string) {
		s, gone, missed := settled(t, seed, members...), members[0], members[len(members)-1]
		s.pages[missed].gap(2500 * time.Millisecond) // it does not hear of the removal
		s.leave(gone)
		s.run(time.Second)
		s.restart(time.Second)
		for range 40 {
			if s.run(time.Second); s.uses(gone) {
				t.Fatal("the key of who left is in use again")
			}
		}
		if !s.hear(members[1:]...) {
			t.Error("the others did not come together")
		}
	})
}

func TestAMemberThatIsAwakeIsNeverRemovedForSilence(t *testing.T) {
	each(t, []int{3, 8}, func(t *testing.T, seed uint64, members []string) {
		s := settled(t, seed, members...)
		var next time.Time
		tries := 0
		s.pages[members[0]].habits.act = func(p *simPage) bool {
			if p.online() && p.leads() && !p.sim.now.Before(next) {
				tries++
				next = p.sim.now.Add(10 * time.Second)
				victim := members[1+p.sim.r.IntN(len(members)-1)]
				p.sim.seq++
				st := &treeState{id: fmt.Sprint("state ", p.sim.seq), leaves: map[string]PackageID{}}
				st.proof = proof(st.id)
				p.sendCommit(Commit{Base: &Claim{Run: p.run, Number: p.number, Proof: p.state.proof}, Next: st.proof, Commit: []byte(st.id), Removes: users(victim)}, st)
			}
			return true
		}
		for _, m := range members[1:] {
			s.after(0, func() { s.beats(s.pages[m]) })
		}
		number := s.line.number
		for range 240 { // 40 minutes: these pages do not renew their keys, so a little later they would have to go
			s.run(10 * time.Second)
			s.pages[members[0]].act()
		}
		if tries < 200 {
			t.Errorf("only %d tries", tries)
		}
		if s.line.number != number || !s.hear(members[1:]...) {
			t.Error("a removal was taken")
		}
	})
}

func (s *sim) beats(p *simPage) {
	if p.link != nil && !p.closed {
		p.send(KindBeat, Beat{Heartbeat: []byte("signed")})
	}
	s.after(5*time.Minute, func() { s.beats(p) })
}

// The case that is known from live Talks: a member is gone but still holds its seat, and others reload.
func TestReloadsWhileAnotherMemberIsGoneButHoldsItsSeat(t *testing.T) {
	const load = 500 * time.Millisecond
	for name, c := range map[string]struct {
		away func(s *sim, lead string)
		all  time.Duration
	}{
		"its connection dropped": {func(s *sim, lead string) { s.pages[lead].gap(time.Minute) }, 1200 * time.Millisecond},
		"its link is dead":       {func(s *sim, lead string) { s.cut(lead) }, 6500 * time.Millisecond},
		"it is frozen":           {func(s *sim, lead string) { s.pages[lead].freeze(5 * time.Minute) }, 6500 * time.Millisecond},
	} {
		for _, everybody := range []bool{false, true} {
			t.Run(fmt.Sprint(name, ", all others reload: ", everybody), func(t *testing.T) {
				each(t, []int{3, 5, 45}, func(t *testing.T, seed uint64, members []string) {
					s, rest := settled(t, seed, members...), members[1:]
					c.away(s, members[0])
					s.run(s.between(500*time.Millisecond, 4*time.Second)())
					reloading := rest[:1]
					if everybody {
						reloading = rest
					}
					for _, m := range reloading {
						s.open(m, load)
					}
					got := s.until(30*time.Second, func() bool { return s.hear(rest...) }) - load
					atMost(t, "until all others hear each other", got, c.all)
				})
			})
		}
	}
}

func TestAMemberThatProposesAllTheTimeCostsOneNewKeyAMinute(t *testing.T) {
	each(t, []int{3, 10}, func(t *testing.T, seed uint64, members []string) {
		s := settled(t, seed, members...)
		eve := s.pages[members[len(members)-1]]
		eve.habits.act = func(p *simPage) bool {
			if p.online() && len(p.view.seats[user(p.name)].Proposal) == 0 {
				p.send(KindPropose, Propose{Number: p.number, Proposal: []byte("update")})
			}
			return true
		}
		s.taken = 0
		for range 600 {
			eve.act()
			s.run(500 * time.Millisecond)
		}
		if s.taken < 4 || s.taken > 6 {
			t.Errorf("%d new keys in five minutes", s.taken)
		}
	})
}

func TestMembersWhoComplainTogetherHaveNoEndlessTries(t *testing.T) {
	honest, hostile := []string{"anna", "ben", "cleo", "dora"}, []string{"eve", "trudy"}
	k := grouped(t, honest...)
	for _, e := range hostile {
		k.enter(e, nil)
	}
	before := k.line.number
	for range 300 { // a minute; the lead lets them in at once, as an honest one does
		if k.line.seatOf(user("eve")).pkg != nil && k.line.seatOf(user("trudy")).pkg != nil {
			c := k.letIn(hostile...)
			for _, e := range hostile {
				if _, in := k.line.names[user(e)]; in {
					c.Removes = append(c.Removes, user(e))
				}
			}
			k.taken(k.leads(), c)
			for _, h := range honest {
				k.prove(h)
			}
			for _, e := range hostile {
				k.send(e, KindComplain, Complain{Number: k.line.number})
			}
		}
		for _, e := range hostile {
			if k.line.seatOf(user(e)).pkg == nil {
				k.send(e, KindOffer, Offer{Package: pack(e)})
			}
		}
		k.wait(200*time.Millisecond, with(honest, hostile...)...)
	}
	if n := k.line.number - before; n > 9 {
		t.Errorf("%d new keys in a minute", n)
	}
}

// A member that leads, lets newcomers wait for 4.9 s, spoils their welcome, and is ready to be first with each package after that.
func TestAMemberThatLedOnceDoesNotKeepNewcomersOut(t *testing.T) {
	for _, near := range []bool{false, true} {
		for _, newcomers := range [][]string{{"dora"}, {"dora", "erik", "fred"}} {
			t.Run(fmt.Sprint(len(newcomers), " newcomers, nearer to the server: ", near), func(t *testing.T) {
				t.Parallel()
				for seed := range uint64(20) {
					s := settled(t, seed, "mallory", "anna", "ben", "cleo")
					s.pages["mallory"].habits = habits{act: s.spoiler(newcomers), near: near}
					for _, m := range newcomers {
						s.open(m, 0)
					}
					honest := with([]string{"anna", "ben", "cleo"}, newcomers...)
					atMost(t, "until all honest hear each other", s.until(5*time.Minute, func() bool { return s.hear(honest...) }), 9*time.Second)
				}
			})
		}
	}
}

// spoiler uses each package of the victims once, as soon as it could be taken, with a welcome they cannot use.
func (s *sim) spoiler(victims []string) func(*simPage) bool {
	used := map[PackageID]bool{}
	var since time.Time
	return func(p *simPage) bool {
		if p.pend != nil || !p.online() {
			return false
		}
		s.seq++
		st := &treeState{id: fmt.Sprint("state ", s.seq), leaves: maps.Clone(p.state.leaves), cannot: func(m string) bool { return slices.Contains(victims, m) }}
		st.proof = proof(st.id)
		c := Commit{Base: &Claim{Run: p.run, Number: p.number, Proof: p.state.proof}, Next: st.proof, Commit: []byte(st.id)}
		for _, v := range victims {
			if id := PackageIDOf(p.view.seats[user(v)].Package); len(p.view.seats[user(v)].Package) > 0 && !used[id] {
				p.part(&c, st, v)
			}
		}
		if len(c.Adds) == 0 {
			return false
		}
		if since.IsZero() {
			since = s.now
		}
		if s.now.Sub(since) < 4900*time.Millisecond {
			s.after(50*time.Millisecond, p.act)
			return true
		}
		for _, a := range c.Adds {
			used[a.Package] = true
		}
		c.Welcome = []byte(st.id)
		s.states[st.id], p.pend = st, st
		p.send(KindCommit, c) // it was ready
		return true
	}
}
