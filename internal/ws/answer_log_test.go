package ws

import (
	"encoding/json"
	"log/slog"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/sfu"
	"github.com/pion/webrtc/v4"
)

func answerFromBrowser(t *testing.T, offer webrtc.SessionDescription) webrtc.SessionDescription {
	t.Helper()
	browser, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = browser.Close() })
	if err := browser.SetRemoteDescription(offer); err != nil {
		t.Fatal(err)
	}
	answer, err := browser.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := browser.SetLocalDescription(answer); err != nil {
		t.Fatal(err)
	}
	return answer
}

func TestHandleAnswerLogsWarnOnlyWhenOfferIsPending(t *testing.T) {
	previous := slog.Default()
	t.Cleanup(func() { slog.SetDefault(previous) })
	// The SFU logs from its own goroutines, so the capture needs the lock of logCapture.
	record := func() *logCapture {
		l := &logCapture{}
		slog.SetDefault(slog.New(slog.NewTextHandler(l, &slog.HandlerOptions{Level: slog.LevelDebug})))
		return l
	}
	logs := record()

	s, err := sfu.NewSFU(0, 0, []string{"127.0.0.1"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })

	offers := make(chan webrtc.SessionDescription, 4)
	userID := uuid.New()
	_, peer, err := s.Join(uuid.New(), userID, "", func(o webrtc.SessionDescription) { offers <- o }, nil)
	if err != nil {
		t.Fatal(err)
	}
	var offer webrtc.SessionDescription
	select {
	case offer = <-offers:
	case <-time.After(5 * time.Second):
		t.Fatal("initial offer missing")
	}

	c := &Client{User: auth.User{ID: userID, Username: "marvin"}}
	c.setPeer(peer)

	// While an offer is pending, a bad answer leaves it open for the watchdog and warns.
	c.handleAnswer(json.RawMessage(`{"type":"answer","sdp":"v=0\r\nnot an answer\r\n"}`))
	if !strings.Contains(logs.String(), `level=WARN msg="sfu set remote description, the offer is sent again"`) {
		t.Fatalf("expected resend warning while offer is pending, got: %s", logs.String())
	}

	// Apply a valid answer so the peer moves to stable, then deliver the same answer again.
	rawAnswer, err := json.Marshal(answerFromBrowser(t, offer))
	if err != nil {
		t.Fatal(err)
	}
	c.handleAnswer(rawAnswer)
	if peer.PC.SignalingState() != webrtc.SignalingStateStable {
		t.Fatalf("signaling state = %s, want stable", peer.PC.SignalingState())
	}
	logs = record()
	c.handleAnswer(rawAnswer)

	out := logs.String()
	if strings.Contains(out, "the offer is sent again") {
		t.Fatalf("stale answer in stable state claimed the offer is sent again: %s", out)
	}
	if strings.Contains(out, "level=WARN") {
		t.Fatalf("stale answer in stable state logged at WARN: %s", out)
	}
	if !strings.Contains(out, `level=DEBUG msg="sfu ignored answer without pending offer"`) {
		t.Fatalf("expected debug log for stale answer, got: %s", out)
	}
}

// An answer Pion takes and then fails on leaves no offer to repeat: the operator must see it.
func TestHandleAnswerWarnsWhenTheAnswerIsAppliedOnlyInPart(t *testing.T) {
	logs := captureLog(t)
	s, err := sfu.NewSFU(0, 0, []string{"127.0.0.1"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	offers := make(chan webrtc.SessionDescription, 4)
	userID := uuid.New()
	_, peer, err := s.Join(uuid.New(), userID, "", func(o webrtc.SessionDescription) { offers <- o }, nil)
	if err != nil {
		t.Fatal(err)
	}
	var offer webrtc.SessionDescription
	select {
	case offer = <-offers:
	case <-time.After(5 * time.Second):
		t.Fatal("initial offer missing")
	}
	answer := answerFromBrowser(t, offer)
	answer.SDP = regexp.MustCompile(`a=fingerprint:[^\r]*\r\n`).ReplaceAllString(answer.SDP, "")
	raw, err := json.Marshal(answer)
	if err != nil {
		t.Fatal(err)
	}
	c := &Client{User: auth.User{ID: userID, Username: "marvin"}}
	c.setPeer(peer)
	c.handleAnswer(raw)
	if got := logs.attr("sfu applied the answer only in part", "level"); len(got) != 1 || got[0] != "WARN" {
		t.Fatalf("half applied answer not reported at WARN: %s", logs.String())
	}
}
