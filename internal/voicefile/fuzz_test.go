package voicefile

import (
	"bytes"
	"os"
	"testing"
)

func FuzzRepack(f *testing.F) {
	f.Add([]byte(nil))
	f.Add([]byte("OggS"))
	f.Add(bytes.Repeat([]byte{0xA0, 0xFF}, 64))
	f.Add(recordingOf(312, 3, []byte{0x08}))
	f.Add(recordingOf(0, 2, []byte{0x80}))
	f.Add(nestOf(256))
	chrome, err := os.ReadFile("testdata/chromium.webm")
	if err != nil {
		f.Fatal(err)
	}
	fox, err := os.ReadFile("testdata/firefox.webm")
	if err != nil {
		f.Fatal(err)
	}
	f.Add(chrome)
	f.Add(fox)
	f.Add(chrome[:len(chrome)/2])
	f.Fuzz(func(t *testing.T, in []byte) {
		out, err := Repack(in)
		if err != nil {
			if out != nil {
				t.Fatal("bytes with an error")
			}
			return
		}
		if len(out) > maxOutput {
			t.Fatalf("output %d", len(out))
		}
		got, dur, err := packetsOf(out)
		if err != nil {
			t.Fatal(err)
		}
		rec, err := readRecording(in)
		if err != nil {
			t.Fatal(err)
		}
		skip := uint64(rec.head[10]) | uint64(rec.head[11])<<8
		if !samePackets(got, rec.packets) || uint64(dur)+skip != rec.total || len(got) > maxPackets || dur > maxSamples {
			t.Fatalf("duration %d packets %d total %d", dur, len(got), rec.total)
		}
		for _, p := range got {
			if len(p) == 0 || len(p) > maxPacket {
				t.Fatalf("packet %d", len(p))
			}
		}
		if again, err := Repack(out); err == nil || again != nil {
			t.Fatal("mp4 accepted")
		}
	})
}
