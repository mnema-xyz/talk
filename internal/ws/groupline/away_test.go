package groupline

import (
	"fmt"
	"maps"
	"slices"
	"testing"
	"time"
)

// A member that was without a connection for more than 15 seconds in total has
// to take a new key (rule 8). Its page does so by itself; these tests are about
// the server, which holds a page to it that does not. Without that one member
// silences all others: their own clocks add up for how long it was missing.

// away lets a page drop its connection for a while and come back with a state.
func (k *talk) away(page string, d time.Duration, state Claim) {
	k.lose(page)
	k.now = k.now.Add(d)
	k.enter(page, &state)
}

func (k *talk) waitsAnew(page string) bool {
	s := k.line.seatOf(user(page))
	return !s.onLine() && len(s.pkg) > 0
}

func TestWhoWasAwayForTooLongInTotalNeedsANewKey(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	state := k.line.current()
	k.away("ben", 9*time.Second, state)
	k.away("ben", 6*time.Second, state)
	if !k.line.seatOf(user("ben")).onLine() {
		t.Fatal("15 seconds in total are allowed")
	}
	k.away("ben", time.Second, state)
	if !k.waitsAnew("ben") {
		t.Fatal("ben goes on with the old key")
	}

	// Nothing it can say about the old key helps.
	k.prove("ben")
	c := k.from()
	k.wait(RenewEvery, "anna", "ben", "cleo")
	k.send("ben", KindOffer, Offer{Package: pack("ben")})
	k.refused("ben", c, NotCurrent)
	if k.prove("ben"); !k.waitsAnew("ben") {
		t.Error("ben is back on the line with the old key")
	}

	k.taken("anna", withRemoves(k.letIn("ben"), "ben"))
	k.prove("ben")
	k.away("ben", AwayFor, k.line.current())
	if !k.line.seatOf(user("ben")).onLine() {
		t.Error("the time from before counts against the new key")
	}
}

func TestLeavingAndComingBackDoesNotStartTheTimeAwayAnew(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	state := k.line.current()
	for range 2 {
		k.gone("ben") // and nobody takes ben out in time
		k.now = k.now.Add(8 * time.Second)
		k.enter("ben", &state)
	}
	if !k.waitsAnew("ben") {
		t.Error("ben goes on with the old key after 16 seconds")
	}
}

func TestTheTimeAwayRunsFromTheDropAndNotFromTheEndOfTheSeat(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	state := k.line.current()
	k.lose("ben")
	k.now = k.now.Add(14 * time.Second)
	k.gone("ben")
	k.now = k.now.Add(2 * time.Second)
	if k.enter("ben", &state); !k.waitsAnew("ben") {
		t.Error("ben goes on with the old key after 16 seconds")
	}
}

// A page can ask for a new key with a package nobody can use, and so keep the
// old one in everybody's tree. To take the old one out is work like any other.
func TestTheOldKeyOfWhoCannotBeLetInIsTakenOut(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	k.taken("anna", k.from()) // the lead has used up its minute
	k.proveAll()
	k.away("ben", 16*time.Second, k.line.current())
	k.refused("cleo", k.removes("ben"), NotLead)
	k.wait(TurnAfter, "anna", "ben", "cleo")
	k.taken("cleo", k.removes("ben"))
	k.wantLead("cleo", "who did the work leads")
	k.taken("cleo", k.from())
	k.refused("cleo", k.removes("ben"), NothingToDo) // ben is out already
}

func TestLettingInAnewIsNotOverdueBecauseTheOldKeyIs(t *testing.T) {
	k := grouped(t, "anna", "ben", "cleo")
	k.away("ben", 16*time.Second, k.line.current())
	k.wait(4*time.Second, "anna", "ben", "cleo")
	k.send("ben", KindOffer, Offer{Package: pack("ben")})
	k.wait(4*time.Second, "anna", "ben", "cleo")
	k.refused("cleo", withRemoves(k.letIn("ben"), "ben"), NotLead) // the lead has the first try with the new package
	k.taken("anna", withRemoves(k.letIn("ben"), "ben"))
}

func TestWhoProvesTheStateHasNoOldKeyAnyMore(t *testing.T) {
	k := grouped(t, "anna", "ben")
	for range AskAtOnce + 1 {
		k.send("ben", KindOffer, Offer{Package: pack("ben")})
	}
	last := func() Seat { return k.told("anna", KindSeat)[0].(Seat) }
	if s := last(); !s.OldKey || len(s.Package) > 0 {
		t.Fatalf("ben is off the line and has no try left, and anna was told %s", asJSON(t, s))
	}
	if k.prove("ben"); len(k.told("anna", KindSeat)) == 0 || last().OldKey {
		t.Error("anna goes on believing that ben has to be taken out")
	}
}

// missing lets time pass and returns the longest time in total for which a
// member of an honest page's tree was not connected, as that page counts it. A
// member that was let in anew counts anew. Five pages stand for all.
func (s *sim) missing(d time.Duration, honest ...string) (longest time.Duration) {
	const step = time.Second
	type watched struct {
		page, member string
		key          PackageID
	}
	total := map[watched]time.Duration{}
	for end := s.now.Add(d); s.now.Before(end); {
		s.run(step)
		for _, name := range honest[max(0, len(honest)-5):] {
			p := s.pages[name]
			if p.state == nil || !p.told {
				continue
			}
			for m, id := range p.state.leaves {
				if m == name || p.view.seats[user(m)].Status == SeatHere {
					continue
				}
				w := watched{name, m, id}
				total[w] += step
				longest = max(longest, total[w])
			}
		}
	}
	return longest
}

// A page drops its connection for 29 seconds, comes back for one, and so on, as
// if nothing had happened.
func TestAMemberThatIsAwayAgainAndAgainSilencesNobody(t *testing.T) {
	for name, habit := range map[string]func() habits{
		"with its old key":                func() habits { return habits{flaps: true} },
		"and asks with junk":              func() habits { return habits{flaps: true, junk: true} },
		"and says it cannot follow first": func() habits { return habits{flaps: true, act: complainsOnce()} },
	} {
		t.Run(name, func(t *testing.T) {
			each(t, []int{3, 10, 100}, func(t *testing.T, seed uint64, members []string) {
				s := settled(t, seed, members...)
				bad, honest := s.pages[members[0]], members[1:]
				bad.habits = habit()
				var flap func()
				flap = func() {
					if bad.link != nil {
						bad.gap(29 * time.Second)
					}
					s.after(30*time.Second, flap)
				}
				flap()
				before := s.taken
				missing, apart := s.missing(3*time.Minute, honest...), s.apart(20*time.Second, honest...)
				atMost(t, "a member missing in total", missing, missingFor-20*time.Second)
				atMost(t, "the others apart", apart, 10*time.Second)
				t.Logf("missing %v, apart %v, %d commits", missing, apart, s.taken-before)
				if perMinute := (s.taken - before) / 3; perMinute > 5 {
					t.Errorf("%d new keys a minute", perMinute)
				}
			})
		})
	}
}

// complainsOnce says about each commit that it cannot follow it, and so leaves the line without asking.
func complainsOnce() func(*simPage) bool {
	last := uint64(0)
	return func(p *simPage) bool {
		if p.state == nil || last == p.number {
			return p.state != nil
		}
		last = p.number
		p.send(KindComplain, Complain{Number: p.number})
		return true
	}
}

// Honest members on a train: their connections drop for 5 to 14 seconds, again
// and again. That costs a new key when their own page asks for one, never
// because the server does, and nobody is silenced by it.
func TestDropsOnATrainCostNoMoreKeysThanThePagesAskFor(t *testing.T) {
	riders := map[int]int{3: 1, 10: 5, 100: 30}
	each(t, []int{3, 10, 100}, func(t *testing.T, seed uint64, members []string) {
		s := settled(t, seed, members...)
		drops, before := 0, s.taken
		connected, gone := s.between(10*time.Second, 40*time.Second), s.between(5*time.Second, 14*time.Second)
		for _, name := range members[:riders[len(members)]] {
			p := s.pages[name]
			var ride func()
			ride = func() {
				if p.link != nil {
					drops++
					p.gap(gone())
				}
				s.after(14*time.Second+connected(), ride)
			}
			s.after(connected(), ride)
		}
		trip := 4 * time.Minute
		if len(members) > 20 {
			trip = 90 * time.Second
		}
		missing := s.missing(trip, members...)
		atMost(t, "a member missing in total", missing, missingFor-20*time.Second)
		t.Logf("%d drops of %d riders in %v: away for too long %d times, behind %d times, %d commits, missing %v",
			drops, riders[len(members)], trip, s.renewed, s.behind, s.taken-before, missing)
		if s.demanded > 0 {
			t.Errorf("the server asked for %d new keys that the pages did not ask for", s.demanded)
		}
		if s.taken-before > s.renewed+s.behind {
			t.Errorf("%d commits", s.taken-before)
		}
	})
}

// Two members work together: one leads and does nothing, the other comes and
// goes with its old key.
func TestTwoWhoKeepAnOldKeyTogetherSilenceNobody(t *testing.T) {
	nothing := func(*simPage) bool { return true }
	usesUpItsTries := func(p *simPage) bool { // so nobody sees it wait
		if p.asked {
			p.send(KindOffer, Offer{Package: p.newPackage()})
		}
		return true
	}
	leaves, drops := (*simPage).hop, (*simPage).gap
	for name, ben := range map[string]struct {
		act func(*simPage) bool
		off func(*simPage, time.Duration)
	}{
		"leaves again and again":         {nothing, leaves},
		"drops again and again":          {nothing, drops},
		"leaves and never seems to wait": {usesUpItsTries, leaves},
		"drops and never seems to wait":  {usesUpItsTries, drops},
	} {
		t.Run(name, func(t *testing.T) {
			each(t, []int{4, 10, 40}, func(t *testing.T, seed uint64, members []string) {
				s := settled(t, seed, members...)
				s.pages[members[0]].habits.act = nothing
				p, honest := s.pages[members[1]], members[2:]
				p.habits = habits{flaps: true, act: ben.act}
				var hop func()
				hop = func() {
					if p.link != nil {
						ben.off(p, 4*time.Second)
					}
					s.after(5*time.Second, hop)
				}
				s.after(time.Second, hop)
				missing := s.missing(2*time.Minute, honest...)
				atMost(t, "a member missing in total", missing, missingFor-20*time.Second)
				t.Logf("missing %v", missing)
			})
		})
	}
}

// hop leaves the Talk and comes back with the state it had.
func (p *simPage) hop(d time.Duration) {
	p.link.alive, p.link, p.told, p.inbox = false, nil, false, nil
	p.sim.send(p.sim.line.Gone(p.sim.now, user(p.name)))
	p.sim.after(d, p.connect)
}

// Some members say that they cannot follow and then sit there without asking.
// Their old keys are overdue work, but no reason for their friend, who does not
// lead, to be first with a newcomer's package and spoil it.
func TestFriendsWithOldKeysDoNotKeepANewcomerOut(t *testing.T) {
	for seed := range uint64(10) {
		honest, friends := manyMembers(3), []string{"friend 1", "friend 2", "friend 3", "friend 4"}
		s := settled(t, seed, with(honest, append(friends, "spoiler")...)...)
		for _, name := range friends {
			p := s.pages[name]
			p.habits.act = func(*simPage) bool { return true }
			p.send(KindComplain, Complain{Number: p.number})
			p.drops()
			s.run(time.Second)
		}
		s.pages["spoiler"].habits = habits{near: true, act: func(p *simPage) bool { return !p.online() || p.takesOutAndSpoils(friends) }}
		s.run(TurnAfter + time.Second)
		s.open("newcomer", 0)
		atMost(t, "until the newcomer is in", s.until(time.Minute, func() bool { return s.hear(with(honest, "newcomer")...) }), time.Second)
	}
}

// takesOutAndSpoils commits as soon as somebody waits: one old key goes, and the welcome is one nobody can use.
func (p *simPage) takesOutAndSpoils(friends []string) bool {
	seat := p.view.seats[user("newcomer")]
	i := slices.IndexFunc(friends, func(f string) bool { return p.view.seats[user(f)].OldKey })
	if len(seat.Package) == 0 || i < 0 {
		return true
	}
	st := &treeState{id: fmt.Sprint("spoiled ", p.sim.seq), leaves: maps.Clone(p.state.leaves), cannot: func(m string) bool { return m == "newcomer" }}
	p.sim.seq++
	id := PackageIDOf(seat.Package)
	delete(st.leaves, friends[i])
	st.leaves["newcomer"], st.proof = id, proof(st.id)
	p.sendCommit(Commit{
		Base: &Claim{Run: p.run, Number: p.number, Proof: p.state.proof}, Next: st.proof, Commit: []byte(st.id),
		Adds: []Add{{User: user("newcomer"), Package: id}}, Removes: users(friends[i]),
	}, st)
	return true
}
