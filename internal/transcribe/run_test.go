package transcribe

import (
	"bytes"
	"context"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestTheProgramRefusesAWeakTokenAndUnknownWords(t *testing.T) {
	env := func(string) string { return testToken[1:] }
	out := &bytes.Buffer{}
	if code := Run(nil, env, out); code != 1 || !strings.Contains(out.String(), "TRANSCRIBE_TOKEN") {
		t.Fatalf("%d %s", code, out)
	}
	if code := Run([]string{"help"}, env, out); code != 2 {
		t.Fatal(code)
	}
}

func TestTheProgramSaysWhereItListensAndEndsWhenAsked(t *testing.T) {
	stopped, stop := context.WithCancel(t.Context())
	stop()
	out := &bytes.Buffer{}
	log := slog.New(slog.NewTextHandler(out, nil))
	if code := listen(stopped, "127.0.0.1:0", testToken, log, out); code != 0 || !strings.Contains(out.String(), "msg=ready addr=127.0.0.1:") {
		t.Fatalf("%d %s", code, out)
	}
}

func TestTheProgramSaysThatItsAddressIsTaken(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	out := &bytes.Buffer{}
	if code := listen(t.Context(), ln.Addr().String(), testToken, slog.New(slog.NewTextHandler(out, nil)), out); code != 1 || !strings.Contains(out.String(), "cannot listen") {
		t.Fatalf("%d %s", code, out)
	}
}

func TestTheProgramEndsAtOnceInTheMiddleOfAJob(t *testing.T) {
	s, _ := fakeServer(t, "slow")
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(t.Context())
	served := make(chan error)
	go func() { served <- s.serve(ctx, ln) }()
	url := "http://" + ln.Addr().String()
	if code := health(url+"/healthz", &bytes.Buffer{}); code != 0 {
		t.Fatal("not healthy")
	}
	r, err := http.NewRequest("POST", url+"/v1/transcribe", bytes.NewReader(voice(t, 1, 0.5)))
	if err != nil {
		t.Fatal(err)
	}
	r.Header.Set("Authorization", "Bearer "+testToken)
	status := make(chan int)
	go func() {
		res, err := http.DefaultClient.Do(r)
		if err != nil {
			status <- 0
			return
		}
		res.Body.Close()
		status <- res.StatusCode
	}()
	for len(s.place) == 0 {
		time.Sleep(time.Millisecond)
	}
	stop()
	if got := <-status; got != http.StatusServiceUnavailable {
		t.Fatalf("the caller got %d", got)
	}
	if err := <-served; err != nil {
		t.Fatal(err)
	}
	if s.engine.proc != nil {
		t.Fatal("the model still runs")
	}
}

func TestServingEndsWithAnErrorWhenTheAddressIsGone(t *testing.T) {
	s, _ := fakeServer(t, "")
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ln.Close()
	if err := s.serve(t.Context(), ln); err == nil {
		t.Fatal("no error")
	}
}

func TestHealthSaysWhenNobodyAnswersOrTheWrongOne(t *testing.T) {
	web := httptest.NewServer(http.NotFoundHandler())
	if code := health(web.URL, &bytes.Buffer{}); code != 1 {
		t.Fatal("a stranger counted as healthy")
	}
	web.Close()
	if code := health(web.URL, &bytes.Buffer{}); code != 1 {
		t.Fatal("nobody counted as healthy")
	}
}
