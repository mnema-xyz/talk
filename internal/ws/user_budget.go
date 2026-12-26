package ws

import (
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/events"
)

const (
	// maxUserFramesPerSec and maxUserEventsPerSec bound all of one account's
	// browser connections together. The per-connection budgets stop
	// one noisy socket; these stop an account from multiplying them by opening
	// several (up to maxBrowserSockets browser sockets). They
	// leave room for a few busy tabs, which a person never keeps up.
	maxUserFramesPerSec = 2 * maxFramesPerSec
	maxUserEventsPerSec = 2 * maxEventsPerSec
	// userBudgetSweepEvery spaces the removal of idle accounts' windows.
	userBudgetSweepEvery = time.Minute
	// maxUserAnswersPerSec and maxUserAnswerBytesPerSec bound the SDP answers
	// of all of one account's connections together. An answer is one per
	// negotiation and under ~20 KiB; each one costs a vet parse and Pion's
	// own, so counting frames alone let one account spend ~0.4 core on 64 KiB
	// answers.
	maxUserAnswersPerSec     = 10
	maxUserAnswerBytesPerSec = 256 << 10
)

type userWindow struct {
	start          time.Time
	frames, events int
	answers        int
	answerBytes    int
	group          int
	groupBytes     int
}

// userBudgets is the per-account, cross-connection flood guard. What a page
// sends for a media group is counted only here, so several sockets of one
// account cannot add up to a larger fan-out than one.
type userBudgets struct {
	mu        sync.Mutex
	m         map[uuid.UUID]*userWindow
	lastSweep time.Time
}

// windowLocked returns userID's current one-second window.
func (u *userBudgets) windowLocked(userID uuid.UUID, now time.Time) *userWindow {
	if u.m == nil {
		u.m = map[uuid.UUID]*userWindow{}
	}
	if now.Sub(u.lastSweep) >= userBudgetSweepEvery {
		u.lastSweep = now
		for id, w := range u.m {
			if now.Sub(w.start) >= time.Second {
				delete(u.m, id)
			}
		}
	}
	w := u.m[userID]
	if w == nil || now.Sub(w.start) >= time.Second {
		w = &userWindow{start: now}
		u.m[userID] = w
	}
	return w
}

// allowFrame counts a raw frame of the account against the overall cap.
func (u *userBudgets) allowFrame(userID uuid.UUID, weight int, now time.Time) bool {
	u.mu.Lock()
	defer u.mu.Unlock()
	w := u.windowLocked(userID, now)
	w.frames += weight
	return w.frames <= maxUserFramesPerSec
}

// allowEvent counts a parsed event of the account. Candidates are metered per
// connection only (they belong to one media session and are small); answers
// are also metered here by count and bytes, because each one is parsed twice.
func (u *userBudgets) allowEvent(userID uuid.UUID, eventType string, payloadLen, weight int, now time.Time) bool {
	u.mu.Lock()
	defer u.mu.Unlock()
	w := u.windowLocked(userID, now)
	if isGroupEvent(eventType) {
		w.group += weight
		w.groupBytes += payloadLen * weight
		return w.group <= maxGroupPerSec && w.groupBytes <= maxGroupBytesPerSec
	}
	if eventType == events.ClientWebrtcAnswer {
		w.answers += weight
		w.answerBytes += payloadLen * weight
		return w.answers <= maxUserAnswersPerSec && w.answerBytes <= maxUserAnswerBytesPerSec
	}
	if _, signaling := signalingEvents[eventType]; signaling {
		return true
	}
	w.events += weight
	return w.events <= maxUserEventsPerSec
}

// forget drops the window of an account that went offline.
func (u *userBudgets) forget(userID uuid.UUID) {
	u.mu.Lock()
	delete(u.m, userID)
	u.mu.Unlock()
}
