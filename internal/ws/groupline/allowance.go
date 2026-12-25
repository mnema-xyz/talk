package groupline

import (
	"time"

	"github.com/google/uuid"
)

const (
	// AskAtOnce is how often a member may ask to be let in at once, and
	// AskEvery how long each try takes to come back (rule 7).
	AskAtOnce = 4
	AskEvery  = 15 * time.Second
)

// allowance holds for each member the moment at which it had no try left. It
// belongs to the member, not to the seat: leaving and coming back is no way
// around it.
type allowance map[uuid.UUID]time.Time

// pay takes a try, or returns how long it takes until there is one.
func (a allowance) pay(now time.Time, user uuid.UUID) time.Duration {
	since := a[user]
	if all := now.Add(-AskAtOnce * AskEvery); since.Before(all) {
		since = all
	}
	if wait := AskEvery - now.Sub(since); wait > 0 {
		return wait
	}
	a[user] = since.Add(AskEvery)
	return 0
}

// owe takes a try also when there is none left, so that the next one comes later.
// It reports false for a member who owes one already.
func (a allowance) owe(now time.Time, user uuid.UUID) bool {
	since := a[user]
	if since.After(now) {
		return false
	}
	if all := now.Add(-AskAtOnce * AskEvery); since.Before(all) {
		since = all
	}
	a[user] = since.Add(AskEvery)
	return true
}

func (a allowance) refund(user uuid.UUID) {
	if since, known := a[user]; known {
		a[user] = since.Add(-AskEvery)
	}
}

// forget drops the members who have all their tries again.
func (a allowance) forget(now time.Time) {
	for u, since := range a {
		if now.Sub(since) >= AskAtOnce*AskEvery {
			delete(a, u)
		}
	}
}
