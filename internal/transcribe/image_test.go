//go:build transcriberimage

package transcribe

// The tests of the finished image with the real model, started by
// scripts/transcriber-check.sh with the limits of docker-compose.transcribe.yml:
//
//	TRANSCRIBER_URL, TRANSCRIBER_TOKEN, TRANSCRIBER_CONTAINER
//	TRANSCRIBER_SMALL_URL   the same with half the memory
//	TRANSCRIBER_RECORDINGS  a folder with NAME.wav or NAME.webm, NAME starting
//	                        with xx, and xx.txt with the words that are said

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode"

	"github.com/pion/opus"

	"github.com/mnema-xyz/talk/v4/internal/voicefile"
)

type imageAnswer struct {
	status int
	Text   string
	Error  string
}

func ask(t *testing.T, url, token string, body io.Reader) imageAnswer {
	t.Helper()
	r, err := http.NewRequestWithContext(t.Context(), "POST", url+"/v1/transcribe", body)
	if err != nil {
		t.Fatal(err)
	}
	r.Header.Set("Authorization", "Bearer "+token)
	res, err := http.DefaultClient.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	answer := imageAnswer{status: res.StatusCode}
	if err := json.NewDecoder(res.Body).Decode(&answer); err != nil {
		t.Fatal(err)
	}
	return answer
}

func askFile(t *testing.T, file []byte) imageAnswer {
	t.Helper()
	return ask(t, os.Getenv("TRANSCRIBER_URL"), os.Getenv("TRANSCRIBER_TOKEN"), bytes.NewReader(file))
}

func docker(t *testing.T, args ...string) string {
	t.Helper()
	out, err := exec.Command("docker", append(args, os.Getenv("TRANSCRIBER_CONTAINER"))...).CombinedOutput()
	if err != nil {
		t.Fatalf("docker %v: %v %s", args, err, out)
	}
	return string(out)
}

func modelRuns(t *testing.T) bool {
	t.Helper()
	return strings.Contains(docker(t, "top"), recognizer)
}

// TestImage runs in this order: the first part needs a model that nobody has
// asked for yet.
func TestImage(t *testing.T) {
	t.Run("health does not load the model", func(t *testing.T) {
		if modelRuns(t) || !strings.Contains(docker(t, "inspect", "-f", "{{.State.Health.Status}}"), "healthy") {
			t.Fatal("the model runs, or the container is not healthy")
		}
	})
	t.Run("refuses", imageRefuses)
	if modelRuns(t) {
		t.Fatal("a refused file started the model")
	}
	t.Run("recordings", imageRecordings)
	t.Run("the caller hangs up", imageHangUp)
	t.Run("two jobs at once", imageTwoAtOnce)
	t.Run("five minutes without a pause", imageNoPause)
	t.Run("five minutes of a tone", func(t *testing.T) {
		if got := askFile(t, voice(t, 300, 0.5)); got.status != 200 && got.Error != ReasonNoSpeech {
			t.Fatalf("%+v", got)
		} else {
			t.Logf("answer to a tone: %+v", got)
		}
	})
	t.Run("very short sound", func(t *testing.T) {
		for _, seconds := range []float64{0.02, 0.1, 0.5} {
			if got := askFile(t, voice(t, seconds, 0.5)); got.status != 200 && got.Error != ReasonNoSpeech {
				t.Errorf("%.2f s: %+v", seconds, got)
			}
		}
	})
	t.Run("too little memory", imageMemory)
	t.Run("nothing said is in the log", func(t *testing.T) {
		log := strings.ToLower(docker(t, "logs"))
		for _, said := range recordings(t) {
			for _, word := range words(said.want) {
				if len(word) > 5 && strings.Contains(log, word) {
					t.Errorf("the log has %q", word)
				}
			}
		}
	})
}

func imageRefuses(t *testing.T) {
	url, token := os.Getenv("TRANSCRIBER_URL"), os.Getenv("TRANSCRIBER_TOKEN")
	good := voice(t, 1, 0.5)
	for name, c := range map[string]struct {
		token  string
		file   []byte
		reason string
	}{
		"wrong token":     {strings.Repeat("0", len(token)), good, ReasonToken},
		"no token":        {"", good, ReasonToken},
		"not a recording": {token, []byte("RIFF....WAVEfmt "), ReasonNotVoice},
		"a changed file":  {token, append(bytes.Clone(good), 0), ReasonNotVoice},
		"a broken packet": {token, packed(t, [][]byte{{0x03, 0x41}}), ReasonNotVoice},
		"over 4 MB":       {token, make([]byte, voicefile.MaxBytes+1), ReasonTooLarge},
		"silence":         {token, voice(t, 3, 0), ReasonNoSpeech},
	} {
		if got := ask(t, url, c.token, bytes.NewReader(c.file)); got.Error != c.reason {
			t.Errorf("%s: %+v, want %s", name, got, c.reason)
		}
	}
}

func imageRecordings(t *testing.T) {
	for _, r := range recordings(t) {
		began := time.Now()
		got := askFile(t, r.file)
		wrong, all := distance(words(r.want), words(got.Text)), len(words(r.want))
		t.Logf("%s: %d of %d words wrong, %.1f s for %.1f s of sound: %s", r.name, wrong, all, time.Since(began).Seconds(), r.seconds, got.Text)
		if got.status != 200 || wrong*10 > all {
			t.Errorf("%s: %+v", r.name, got)
		}
	}
}

func imageHangUp(t *testing.T) {
	client := &http.Client{Timeout: 3 * time.Second}
	r, err := http.NewRequestWithContext(t.Context(), "POST", os.Getenv("TRANSCRIBER_URL")+"/v1/transcribe", bytes.NewReader(noPause(t, 300)))
	if err != nil {
		t.Fatal(err)
	}
	r.Header.Set("Authorization", "Bearer "+os.Getenv("TRANSCRIBER_TOKEN"))
	if res, err := client.Do(r); err == nil {
		t.Fatalf("five minutes in three seconds? %s", res.Status)
	}
	// The model may still be giving back its memory: busy is the right answer
	// for that moment.
	for began := time.Now(); time.Since(began) < 10*time.Second; time.Sleep(50 * time.Millisecond) {
		waited := time.Since(began)
		if got := askFile(t, recordings(t)[0].file); got.Error != ReasonBusy {
			t.Logf("free again after %v", waited.Round(time.Millisecond))
			if got.status != 200 {
				t.Fatalf("afterwards: %+v", got)
			}
			return
		}
	}
	t.Fatal("the model goes on for nobody")
}

func imageStillWorks(t *testing.T) {
	t.Helper()
	if got := askFile(t, recordings(t)[0].file); got.status != 200 {
		t.Fatalf("afterwards: %+v", got)
	}
}

func imageTwoAtOnce(t *testing.T) {
	first := make(chan imageAnswer)
	file := noPause(t, 60)
	go func() { first <- askFile(t, file) }()
	for {
		// A small file that is refused at once, unless a job runs.
		if got := askFile(t, []byte("x")); got.Error == ReasonBusy {
			break
		}
		select {
		case got := <-first:
			t.Fatalf("the first job ended before the second was refused: %+v", got)
		case <-time.After(20 * time.Millisecond):
		}
	}
	if got := <-first; got.status != 200 {
		t.Fatalf("%+v", got)
	}
}

func imageNoPause(t *testing.T) {
	said := recordings(t)[0]
	got := askFile(t, noPause(t, 300))
	// The same words again and again, and cut off at the end.
	want := words(strings.Repeat(said.want+" ", len(words(got.Text))/len(words(said.want))+2))
	want = want[:min(len(want), len(words(got.Text)))]
	wrong := distance(want, words(got.Text))
	t.Logf("%d of %d words wrong", wrong, len(want))
	if got.status != 200 || len(want) < 300 || wrong*10 > len(want) {
		t.Fatalf("%+v", got)
	}
}

func imageMemory(t *testing.T) {
	small := os.Getenv("TRANSCRIBER_SMALL_URL")
	for range 2 { // the program itself survives and tries again
		if got := ask(t, small, os.Getenv("TRANSCRIBER_TOKEN"), bytes.NewReader(noPause(t, 60))); got.Error != ReasonMemory {
			t.Fatalf("%+v", got)
		}
	}
	imageStillWorks(t)
}

type recording struct {
	name, want string
	file       []byte
	pcm        []int16 // at 16 kHz
	seconds    float64
}

var loadedRecordings []recording

func recordings(t *testing.T) []recording {
	t.Helper()
	if loadedRecordings != nil {
		return loadedRecordings
	}
	dir := os.Getenv("TRANSCRIBER_RECORDINGS")
	paths, _ := filepath.Glob(filepath.Join(dir, "*.w*"))
	for _, path := range paths {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		name := filepath.Base(path)
		want, err := os.ReadFile(filepath.Join(dir, name[:2]+".txt"))
		if err != nil {
			t.Fatal(err)
		}
		r := recording{name: name, want: string(want)}
		if strings.HasSuffix(name, ".webm") {
			r.file, err = voicefile.Repack(raw)
		} else {
			r.file = spoken(t, wav(t, raw))
		}
		if err != nil {
			t.Fatal(err)
		}
		track, err := voicefile.Read(r.file)
		if err != nil {
			t.Fatal(err)
		}
		if r.pcm, err = decode(t.Context(), track); err != nil {
			t.Fatal(err)
		}
		r.seconds = float64(len(r.pcm)) / rate
		loadedRecordings = append(loadedRecordings, r)
	}
	if len(loadedRecordings) == 0 {
		t.Fatal("no recordings in TRANSCRIBER_RECORDINGS")
	}
	return loadedRecordings
}

// noPause is a recording without its pauses, over and over.
func noPause(t *testing.T, seconds int) []byte {
	t.Helper()
	var speech []int16
	pcm := recordings(t)[0].pcm
	const step = rate / 20
	for ; len(pcm) >= step; pcm = pcm[step:] {
		var sum float64
		for _, s := range pcm[:step] {
			sum += float64(s) * float64(s)
		}
		if math.Sqrt(sum/step) > 150 {
			speech = append(speech, pcm[:step]...)
		}
	}
	for len(speech) < seconds*rate {
		speech = append(speech, speech...)
	}
	sound := make([]float32, seconds*48000)
	for i := range sound {
		sound[i] = float32(speech[i/3]) / 32768
	}
	return spoken(t, sound)
}

// spoken is sound at 48 kHz as a voice message.
func spoken(t *testing.T, sound []float32) []byte {
	t.Helper()
	enc, err := opus.NewEncoder(opus.WithBitrate(32000))
	if err != nil {
		t.Fatal(err)
	}
	var packets [][]byte
	packet := make([]byte, 1275)
	for ; len(sound) >= 960; sound = sound[960:] {
		n, err := enc.EncodeFloat32(sound[:960], packet)
		if err != nil {
			t.Fatal(err)
		}
		packets = append(packets, bytes.Clone(packet[:n]))
	}
	return packed(t, packets)
}

// wav reads 16 bit mono sound and stretches it to 48 kHz.
func wav(t *testing.T, raw []byte) []float32 {
	t.Helper()
	at := bytes.Index(raw, []byte("data"))
	if at < 36 || raw[22] != 1 || raw[34] != 16 {
		t.Fatal("not 16 bit mono")
	}
	from := float64(binary.LittleEndian.Uint32(raw[24:]))
	raw = raw[at+8:]
	sample := func(i int) float64 { return float64(int16(binary.LittleEndian.Uint16(raw[2*i:]))) / 32768 }
	out := make([]float32, int(float64(len(raw)/2-1)*48000/from))
	for i := range out {
		pos := float64(i) * from / 48000
		k := int(pos)
		out[i] = float32(sample(k) + (sample(k+1)-sample(k))*(pos-float64(k)))
	}
	return out
}

// words are the words of a text in lower case; a digit counts as its word.
func words(text string) []string {
	digits := strings.NewReplacer("o'clock", "oclock", "acht", "8", "eight", "8", "drei", "3", "three", "3", "zwei", "2", "two", "2", "one", "1")
	return strings.FieldsFunc(digits.Replace(strings.ToLower(strings.ReplaceAll(text, "’", "'"))), func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsDigit(r) && r != '\''
	})
}

// distance counts the wrong, missing and extra words.
func distance(want, got []string) int {
	row := make([]int, len(got)+1)
	for j := range row {
		row[j] = j
	}
	for i, w := range want {
		before := row[0]
		row[0] = i + 1
		for j, g := range got {
			cost := before
			if w != g {
				cost++
			}
			before = row[j+1]
			row[j+1] = min(cost, before+1, row[j]+1)
		}
	}
	return row[len(got)]
}
