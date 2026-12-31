package transcribe

import (
	"bytes"
	"syscall"
	"testing"
	"time"
)

func TestTheModelStaysForTheNextJobAndLeavesWhenIdle(t *testing.T) {
	s, _ := fakeServer(t, "")
	file := voice(t, 1, 0.5)
	first := post(s, testToken, bytes.NewReader(file)).Body.String()
	if again := post(s, testToken, bytes.NewReader(file)).Body.String(); again != first {
		t.Fatalf("a new model for the second job: %s then %s", first, again)
	}
	proc := s.engine.proc
	s.engine.idle = time.Millisecond
	post(s, testToken, bytes.NewReader(file))
	select {
	case <-proc.exited:
	case <-time.After(10 * time.Second):
		t.Fatal("still there")
	}
	if next := post(s, testToken, bytes.NewReader(file)); next.Code != 200 || next.Body.String() == first {
		t.Fatalf("after the idle time: %d %s", next.Code, next.Body)
	}
}

func TestAModelThatDiedWhileIdleIsReplaced(t *testing.T) {
	s, _ := fakeServer(t, "")
	file := voice(t, 1, 0.5)
	post(s, testToken, bytes.NewReader(file))
	proc := s.engine.proc
	if err := proc.cmd.Process.Signal(syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	<-proc.exited
	if w := post(s, testToken, bytes.NewReader(file)); w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
}

func TestTheModelDoesNotGetTheToken(t *testing.T) {
	t.Setenv("TRANSCRIBE_TOKEN", testToken)
	s, _ := fakeServer(t, "environment")
	wantAnswer(t, post(s, testToken, bytes.NewReader(voice(t, 1, 0.5))), 200, `{"text":"0"}`)
}
