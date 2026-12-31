package transcribe

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/voicefile"
)

func TestAVoiceMessageBecomesText(t *testing.T) {
	s, log := fakeServer(t, "")
	w := post(s, testToken, bytes.NewReader(voice(t, 2, 0.5)))
	if w.Code != 200 || !regexp.MustCompile(`^{"text":"pid\d+ 2s"}\n$`).MatchString(w.Body.String()) {
		t.Fatalf("%d %q", w.Code, w.Body)
	}
	if !strings.Contains(log.String(), "outcome=text sound_s=1.99") {
		t.Fatalf("log: %s", log)
	}
}

func TestNeitherSoundNorTextIsLogged(t *testing.T) {
	for _, behaviour := range []string{"", "cut off", "killed", "talkative"} {
		s, log := fakeServer(t, behaviour)
		post(s, testToken, bytes.NewReader(voice(t, 1, 0.5)))
		if text := log.String(); strings.Contains(text, "pid") || strings.Contains(text, "abc") || len(text) > 400 {
			t.Errorf("%q: %s", behaviour, text)
		}
	}
}

func TestOnlyTheTokenOpensTheDoor(t *testing.T) {
	s, _ := fakeServer(t, "")
	for _, token := range []string{"", "x", testToken + "x", testToken[1:]} {
		body := strings.NewReader("never read")
		wantAnswer(t, post(s, token, body), 401, `{"error":"token"}`)
		if body.Len() != len("never read") {
			t.Fatal("read the file of a stranger")
		}
	}
	r := httptest.NewRequest("POST", "/v1/transcribe", nil)
	r.Header.Set("Authorization", testToken)
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	wantAnswer(t, w, 401, `{"error":"token"}`)
}

func TestOtherAddressesAreNotThere(t *testing.T) {
	s, _ := fakeServer(t, "")
	for _, c := range [][2]string{{"GET", "/v1/transcribe"}, {"POST", "/healthz"}, {"GET", "/"}} {
		w := httptest.NewRecorder()
		s.ServeHTTP(w, httptest.NewRequest(c[0], c[1], nil))
		if w.Code != 404 {
			t.Errorf("%v: %d", c, w.Code)
		}
	}
}

func TestHealthLeavesTheModelAlone(t *testing.T) {
	s, _ := fakeServer(t, "")
	w := httptest.NewRecorder()
	s.ServeHTTP(w, httptest.NewRequest("GET", "/healthz", nil))
	if w.Code != 204 || s.engine.proc != nil {
		t.Fatalf("%d, model started: %v", w.Code, s.engine.proc != nil)
	}
}

func TestFilesThatAreNotOursNeverReachTheModel(t *testing.T) {
	s, _ := fakeServer(t, "")
	good := voice(t, 1, 0.5)
	undecodable := packed(t, [][]byte{{0x03, 0x41}}) // says padding, brings none
	for name, c := range map[string]struct {
		body   []byte
		status int
		answer string
	}{
		"empty":         {nil, 422, `{"error":"not_voice"}`},
		"text":          {[]byte("hello"), 422, `{"error":"not_voice"}`},
		"changed":       {append(bytes.Clone(good), 0), 422, `{"error":"not_voice"}`},
		"broken packet": {undecodable, 422, `{"error":"not_voice"}`},
		"over 4 MB":     {make([]byte, voicefile.MaxBytes+1), 413, `{"error":"too_large"}`},
	} {
		t.Run(name, func(t *testing.T) {
			wantAnswer(t, post(s, testToken, bytes.NewReader(c.body)), c.status, c.answer)
			if s.engine.proc != nil {
				t.Fatal("the model was started")
			}
		})
	}
}

func TestASilentFileIsAnsweredWithoutTheModel(t *testing.T) {
	s, _ := fakeServer(t, "")
	wantAnswer(t, post(s, testToken, bytes.NewReader(voice(t, 3, 0))), 422, `{"error":"no_speech"}`)
	if s.engine.proc != nil {
		t.Fatal("the model was started")
	}
}

func TestSoundWithoutWordsIsNoText(t *testing.T) {
	s, _ := fakeServer(t, "mute")
	wantAnswer(t, post(s, testToken, bytes.NewReader(voice(t, 1, 0.5))), 422, `{"error":"no_speech"}`)
}

func TestAModelThatFailsIsAReasonAndTheNextJobGetsANewOne(t *testing.T) {
	for behaviour, c := range map[string]struct {
		status int
		answer string
	}{
		"broken":          {502, `{"error":"model_failed"}`},
		"stranger":        {502, `{"error":"model_failed"}`},
		"talkative":       {502, `{"error":"model_failed"}`},
		"cut off":         {502, `{"error":"model_failed"}`},
		"killed":          {507, `{"error":"out_of_memory"}`},
		"killed at start": {507, `{"error":"out_of_memory"}`},
	} {
		t.Run(behaviour, func(t *testing.T) {
			s, _ := fakeServer(t, behaviour)
			file := voice(t, 1, 0.5)
			wantAnswer(t, post(s, testToken, bytes.NewReader(file)), c.status, c.answer)
			if s.engine.proc != nil {
				t.Fatal("kept a broken model")
			}
			s.engine.command[2] = "works again"
			if w := post(s, testToken, bytes.NewReader(file)); w.Code != 200 {
				t.Fatalf("afterwards: %d %s", w.Code, w.Body)
			}
		})
	}
}

func TestAMissingProgramIsAReason(t *testing.T) {
	s, _ := fakeServer(t, "")
	s.engine.command = []string{"/does/not/exist"}
	wantAnswer(t, post(s, testToken, bytes.NewReader(voice(t, 1, 0.5))), 502, `{"error":"model_failed"}`)
}

func TestASlowJobEndsAtTheTimeLimitAndFreesThePlace(t *testing.T) {
	s, _ := fakeServer(t, "slow")
	s.job = 300 * time.Millisecond
	file := voice(t, 1, 0.5)
	wantAnswer(t, post(s, testToken, bytes.NewReader(file)), 504, `{"error":"too_slow"}`)
	if s.engine.proc != nil {
		t.Fatal("the slow model still runs")
	}
	s.job = jobTimeout
	s.engine.command[2] = "works again"
	if w := post(s, testToken, bytes.NewReader(file)); w.Code != 200 {
		t.Fatalf("afterwards: %d %s", w.Code, w.Body)
	}
}

func TestASecondJobIsToldToComeBack(t *testing.T) {
	s, _ := fakeServer(t, "slow")
	ctx, giveUp := context.WithCancel(t.Context())
	reading := make(chan struct{})
	first := httptest.NewRequest("POST", "/v1/transcribe", io.MultiReader(bytes.NewReader(voice(t, 1, 0.5)), signalAtEnd(reading))).WithContext(ctx)
	first.Header.Set("Authorization", "Bearer "+testToken)
	done := make(chan *httptest.ResponseRecorder)
	go func() {
		w := httptest.NewRecorder()
		s.ServeHTTP(w, first)
		done <- w
	}()
	<-reading
	second := post(s, testToken, strings.NewReader("anything"))
	wantAnswer(t, second, 503, `{"error":"busy"}`)
	if second.Header().Get("Retry-After") == "" {
		t.Fatal("no Retry-After")
	}
	// The caller of the first one hangs up: the model ends, the place is free.
	giveUp()
	wantAnswer(t, <-done, 503, `{"error":"shutting_down"}`)
	wantAnswer(t, post(s, testToken, nil), 422, `{"error":"not_voice"}`)
}

type signalAtEnd chan struct{}

func (c signalAtEnd) Read([]byte) (int, error) {
	close(c)
	return 0, io.EOF
}

func TestAnUploadThatStallsGivesUpThePlace(t *testing.T) {
	s, _ := fakeServer(t, "")
	s.upload = 200 * time.Millisecond
	web := httptest.NewServer(s)
	defer web.Close()
	body, stalled := io.Pipe()
	defer stalled.Close()
	go func() { _, _ = stalled.Write([]byte("the first bytes")) }()
	r, err := http.NewRequest("POST", web.URL+"/v1/transcribe", body)
	if err != nil {
		t.Fatal(err)
	}
	r.Header.Set("Authorization", "Bearer "+testToken)
	res, err := web.Client().Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	answer, _ := io.ReadAll(res.Body)
	if res.StatusCode != 400 || strings.TrimSpace(string(answer)) != `{"error":"upload"}` {
		t.Fatalf("%d %s", res.StatusCode, answer)
	}
	wantAnswer(t, post(s, testToken, nil), 422, `{"error":"not_voice"}`)
}

func TestAJobMayTakeLongerThanAnUpload(t *testing.T) {
	s, _ := fakeServer(t, "takes a while")
	s.upload = 200 * time.Millisecond
	web := httptest.NewServer(s)
	defer web.Close()
	r, err := http.NewRequest("POST", web.URL+"/v1/transcribe", bytes.NewReader(voice(t, 1, 0.5)))
	if err != nil {
		t.Fatal(err)
	}
	r.Header.Set("Authorization", "Bearer "+testToken)
	res, err := web.Client().Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if answer, _ := io.ReadAll(res.Body); res.StatusCode != 200 || strings.TrimSpace(string(answer)) != `{"text":"ok"}` {
		t.Fatalf("%d %s", res.StatusCode, answer)
	}
}
