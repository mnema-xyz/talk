package ws

import (
	"testing"
	"time"

	"github.com/google/uuid"
)

// Answers are metered per account by count and bytes, across connections.
func TestUserBudgetMetersAnswersPerAccount(t *testing.T) {
	var u userBudgets
	id := uuid.New()
	now := time.Now()
	for i := 0; i < maxUserAnswersPerSec; i++ {
		if !u.allowEvent(id, "webrtc_answer", 8<<10, 1, now) {
			t.Fatalf("answer %d of a normal size was dropped", i)
		}
	}
	if u.allowEvent(id, "webrtc_answer", 8<<10, 1, now) {
		t.Fatal("answers past the per-account count were allowed")
	}
	if !u.allowEvent(uuid.New(), "webrtc_answer", 8<<10, 1, now) {
		t.Fatal("another account was throttled")
	}
	if !u.allowEvent(id, "webrtc_candidate", 100, 1, now) {
		t.Fatal("candidates must not be starved by answers")
	}
	if !u.allowEvent(id, "webrtc_answer", 8<<10, 1, now.Add(time.Second)) {
		t.Fatal("budget did not roll over")
	}

	// Bytes: 64 KiB answers exhaust the byte budget before the count.
	id = uuid.New()
	allowed := 0
	for i := 0; i < maxUserAnswersPerSec; i++ {
		if u.allowEvent(id, "webrtc_answer", 64<<10, 1, now) {
			allowed++
		}
	}
	if want := maxUserAnswerBytesPerSec / (64 << 10); allowed != want {
		t.Fatalf("allowed %d 64 KiB answers, want %d", allowed, want)
	}
}
