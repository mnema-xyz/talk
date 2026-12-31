package transcribe

import (
	"bytes"
	"encoding/binary"
	"io"
	"log/slog"
	"math"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/pion/opus"

	"github.com/mnema-xyz/talk/v4/internal/voicefile"
)

var testToken = strings.Repeat("pass", 8)

// The test binary is also the model process of the tests:
// `<test binary> fake-model <behaviour>`.
func TestMain(m *testing.M) {
	if len(os.Args) == 3 && os.Args[1] == "fake-model" {
		os.Exit(fakeModel(os.Args[2]))
	}
	os.Exit(m.Run())
}

func fakeModel(behaviour string) int {
	send := func(n uint32, text string) {
		_, _ = os.Stdout.Write(append(binary.LittleEndian.AppendUint32(nil, n), text...))
	}
	switch behaviour {
	case "broken":
		return 1
	case "killed at start":
		_ = syscall.Kill(os.Getpid(), syscall.SIGKILL)
	case "stranger":
		send(42, "")
	default:
		send(ready, "")
	}
	for {
		var n uint32
		if binary.Read(os.Stdin, binary.LittleEndian, &n) != nil {
			return 0
		}
		pcm := make([]byte, 2*n)
		if _, err := io.ReadFull(os.Stdin, pcm); err != nil {
			return 1
		}
		switch behaviour {
		case "killed":
			_ = syscall.Kill(os.Getpid(), syscall.SIGKILL)
		case "slow":
			time.Sleep(time.Hour)
		case "takes a while":
			time.Sleep(400 * time.Millisecond)
			send(2, "ok")
		case "talkative":
			send(maxAnswer+1, "")
		case "cut off":
			send(10, "abc")
			return 0
		case "mute":
			send(0, "")
		case "environment":
			text := strconv.Itoa(len(os.Environ()))
			send(uint32(len(text)), text)
		default: // the process and the seconds it heard
			text := " pid" + strconv.Itoa(os.Getpid()) + "\x00\n" + strconv.Itoa(int(math.Round(float64(n)/rate))) + "s\xff "
			send(uint32(len(text)), text)
		}
	}
}

func fakeServer(t *testing.T, behaviour string) (*server, *bytes.Buffer) {
	t.Helper()
	log := &bytes.Buffer{}
	s := newServer(testToken, []string{os.Args[0], "fake-model", behaviour}, slog.New(slog.NewTextHandler(log, nil)))
	t.Cleanup(s.engine.close)
	return s, log
}

func post(s *server, token string, body io.Reader) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", "/v1/transcribe", body)
	r.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	return w
}

func wantAnswer(t *testing.T, w *httptest.ResponseRecorder, status int, body string) {
	t.Helper()
	if w.Code != status || strings.TrimSpace(w.Body.String()) != body {
		t.Fatalf("got %d %s, want %d %s", w.Code, w.Body, status, body)
	}
}

// voice is a voice message as our writer makes it: seconds of a tone, or of
// silence when loud is 0.
func voice(t testing.TB, seconds, loud float64) []byte {
	t.Helper()
	enc, err := opus.NewEncoder()
	if err != nil {
		t.Fatal(err)
	}
	const frame = 960
	pcm, packet := make([]float32, frame), make([]byte, 1275)
	var packets [][]byte
	for at := 0; at < int(seconds*48000); at += frame {
		for i := range pcm {
			pcm[i] = float32(loud * math.Sin(2*math.Pi*440*float64(at+i)/48000))
		}
		n, err := enc.EncodeFloat32(pcm, packet)
		if err != nil {
			t.Fatal(err)
		}
		packets = append(packets, bytes.Clone(packet[:n]))
	}
	return packed(t, packets)
}

// packed puts Opus packets into a recording and through our writer.
func packed(t testing.TB, packets [][]byte) []byte {
	t.Helper()
	element := func(id string, body []byte) []byte {
		size := binary.BigEndian.AppendUint32([]byte(id), 1<<28|uint32(len(body)))
		return append(size, body...)
	}
	head := "OpusHead\x01\x01\x38\x01\x80\xbb\x00\x00\x00\x00\x00"
	track := append(element("\x83", []byte{2}), element("\x86", []byte("A_OPUS"))...)
	track = append(track, element("\x63\xA2", []byte(head))...)
	file := append(element("\x1A\x45\xDF\xA3", nil), element("\x16\x54\xAE\x6B", element("\xAE", track))...)
	for _, p := range packets {
		file = append(file, element("\xA3", append([]byte{0x81, 0, 0, 0x80}, p...))...)
	}
	out, err := voicefile.Repack(file)
	if err != nil {
		t.Fatal(err)
	}
	return out
}
