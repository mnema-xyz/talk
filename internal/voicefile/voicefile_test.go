package voicefile

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"os"
	"testing"
)

func TestStoredBrandIsOneAppleOpens(t *testing.T) {
	out, err := Repack(testdata(t, "chromium.webm"))
	if err != nil {
		t.Fatal(err)
	}
	// Major brand isom, then minor 0, then isom, mp42 and mp41. "M4A " in
	// any of those places is enough for AudioToolbox to refuse the file.
	const want = "\x00\x00\x00\x1cftypisom\x00\x00\x00\x00isommp42mp41"
	if string(out[:len(want)]) != want {
		t.Fatalf("ftyp %q", out[:len(want)])
	}
}

func TestBrowserRecordingsMatchTheMeasuredFile(t *testing.T) {
	cases := []struct {
		name string
		file string
		sum  string
		play uint32
	}{
		{"chromium", "chromium.webm", "5b6a1ebd43015399b6e23fac2b86aabf0a3987481e794de965e49a0225e7f105", 478080},
		{"firefox", "firefox.webm", "ee4f16bf3cfbed97fef68019deaa8fca0a4b7723b350e938eb4c85ba77bce9f4", 462408},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			in := testdata(t, c.file)
			out, err := Repack(in)
			if err != nil {
				t.Fatal(err)
			}
			sum := sha256.Sum256(out)
			if hex.EncodeToString(sum[:]) != c.sum {
				t.Fatalf("mp4 differs from the file that already played: %x", sum)
			}
			got, dur := mustPackets(t, out)
			rec, err := readRecording(in)
			if err != nil {
				t.Fatal(err)
			}
			if !samePackets(got, rec.packets) {
				t.Fatal("packets in the mp4 are not the packets from the webm")
			}
			skip := uint32(binary.LittleEndian.Uint16(rec.head[10:]))
			if dur != c.play || dur != uint32(rec.total)-skip {
				t.Fatalf("duration %d, packets %d, pre-skip %d", dur, len(got), skip)
			}
			if _, err := Repack(out); !errors.Is(err, ErrNotRecording) {
				t.Fatal("the mp4 was accepted as a recording")
			}
		})
	}
}

func TestSyntheticLengthSkipsTheEncoderDelay(t *testing.T) {
	// Ten 20 ms frames and a 312-sample pre-skip: playback is the rest.
	out, err := Repack(recordingOf(312, 10, []byte{0x08}))
	if err != nil {
		t.Fatal(err)
	}
	_, dur := mustPackets(t, out)
	if dur != 10*960-312 {
		t.Fatalf("duration %d", dur)
	}
	if !bytes.Contains(out, []byte{0, 1, 0x01, 0x38}) {
		t.Fatal("channel count or pre-skip was not written")
	}
}

func TestSafariFrameShape(t *testing.T) {
	// Unknown-size segment and cluster, 2.5 ms frames, a cue the reader skips,
	// and a writing-app string that must not be copied.
	frame := []byte{0x80}
	blocks := frames(8, frame)
	cluster := append([]byte{0x1F, 0x43, 0xB6, 0x75, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF}, blocks...)
	info := el([]byte{0x15, 0x49, 0xA9, 0x66}, el([]byte{0x57, 0x41}, []byte("WebKit")))
	cues := el([]byte{0x1C, 0x53, 0xBB, 0x6B}, []byte{0, 0, 0, 0})
	body := append(append(append(info, trackList(oneTrack(ident(1, 0), 1))...), cluster...), cues...)
	in := append(ebml(), append([]byte{0x18, 0x53, 0x80, 0x67, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF}, body...)...)
	out, err := Repack(in)
	if err != nil {
		t.Fatal(err)
	}
	got, dur := mustPackets(t, out)
	if len(got) != 8 || dur != 8*120 || bytes.Contains(out, []byte("WebKit")) {
		t.Fatalf("packets %d duration %d", len(got), dur)
	}
}

func TestStereoAndBlockGroup(t *testing.T) {
	h := ident(2, 0)
	block := grouped(1, []byte{0x08})
	in := webm(trackList(oneTrack(h, 1)), clusterOf(block))
	out, err := Repack(in)
	if err != nil {
		t.Fatal(err)
	}
	got, dur := mustPackets(t, out)
	if len(got) != 1 || !bytes.Equal(got[0], []byte{0x08}) || dur != 960 {
		t.Fatalf("packets %d duration %d", len(got), dur)
	}
	if !bytes.Contains(out, []byte{0, 2, 0, 0}) {
		t.Fatal("two channels were not written")
	}
}

// maxPackets is how many shortest frames fit into the length. The reader
// does not count packets: one more frame is over the length first.
// maxOutput is more than the writer can emit. A packet takes at least six
// bytes of a four-megabyte input and at most twelve in the tables.
const (
	maxPackets = maxSamples / 120
	maxOutput  = 8 << 20
)

func TestShortestFramesFillFiveMinutes(t *testing.T) {
	out, err := Repack(recordingOf(0, maxPackets, []byte{0x80}))
	if err != nil {
		t.Fatal(err)
	}
	got, dur := mustPackets(t, out)
	if len(got) != maxPackets || dur != maxSamples {
		t.Fatalf("packets %d duration %d", len(got), dur)
	}
	refused(t, recordingOf(0, maxPackets+1, []byte{0x80}))
}

func TestOpusDurations(t *testing.T) {
	cases := []struct {
		in   []byte
		want uint32
	}{
		{nil, 0},
		{[]byte{0x08}, 960},
		{[]byte{0x18}, 2880},
		{[]byte{0x60}, 480},
		{[]byte{0x78}, 960},
		{[]byte{0x80}, 120},
		{[]byte{0x88}, 240},
		{[]byte{0x09}, 1920},
		{[]byte{0x0A}, 1920},
		{[]byte{0x0B}, 0},
		{[]byte{0x0B, 0}, 0},
		{[]byte{0x0B, 1}, 960},
		{[]byte{0x0B, 7}, 0},
		{[]byte{0x1B, 2}, 5760},
	}
	for _, c := range cases {
		if got := opusSamples(c.in); got != c.want {
			t.Fatalf("%x: got %d, want %d", c.in, got, c.want)
		}
	}
}

func TestRepackDoesNotKeepTheInput(t *testing.T) {
	in := recordingOf(0, 1, []byte{0x08})
	out, err := Repack(in)
	if err != nil {
		t.Fatal(err)
	}
	kept := append([]byte(nil), out...)
	for i := range in {
		in[i] = 0xFF
	}
	if !bytes.Equal(out, kept) {
		t.Fatal("the mp4 still points at the recording")
	}
}

func testdata(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func refused(t *testing.T, in []byte) {
	t.Helper()
	out, err := Repack(in)
	if !errors.Is(err, ErrNotRecording) || out != nil {
		t.Fatalf("got %v and %d bytes", err, len(out))
	}
}
