package guest

import (
	"testing"

	"github.com/google/uuid"
)

func waitingWithOne(t *testing.T) (*waiting, question) {
	t.Helper()
	w := newWaiting()
	_, q, err := w.add(entry{name: "Max", address: "a"}, Link{ID: uuid.New()}, func() error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	return w, q
}

func TestNobodyAnswersWhileAnAnswerIsCarriedOut(t *testing.T) {
	w, q := waitingWithOne(t)
	no := func(question) (uuid.UUID, string, error) { return uuid.Nil, waitNoAnswer, nil }
	first, _ := w.answer(q.id, func(question) (uuid.UUID, string, error) {
		if second, _ := w.answer(q.id, no); second {
			t.Error("a second answer counted")
		}
		return uuid.Nil, "", nil // this one failed on the way
	})
	if !first {
		t.Fatal("the first answer did not count")
	}
	if again, _ := w.answer(q.id, no); !again {
		t.Error("a question whose yes failed cannot be answered again")
	}
	if late, _ := w.answer(q.id, no); late {
		t.Error("a question that is over was answered")
	}
}

func TestAnAnswerThatCrashesLeavesTheQuestionOpen(t *testing.T) {
	w, q := waitingWithOne(t)
	func() {
		defer func() { _ = recover() }()
		_, _ = w.answer(q.id, func(question) (uuid.UUID, string, error) { panic("planted") })
	}()
	if _, ok := w.open(q.id); !ok {
		t.Error("the question hangs")
	}
}
