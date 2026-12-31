package voicefile

import (
	"bytes"
	"encoding/binary"
	"os"
	"testing"
)

func TestReadGivesBackThePacketsOfARecording(t *testing.T) {
	for _, name := range []string{"testdata/chromium.webm", "testdata/firefox.webm"} {
		t.Run(name, func(t *testing.T) {
			in, err := os.ReadFile(name)
			if err != nil {
				t.Fatal(err)
			}
			rec, err := readRecording(in)
			if err != nil {
				t.Fatal(err)
			}
			track, err := Read(repacked(t, in))
			if err != nil {
				t.Fatal(err)
			}
			if !samePackets(track.Packets, rec.packets) || track.Samples != int(rec.total) || track.Channels != int(rec.head[9]) ||
				track.PreSkip != int(binary.LittleEndian.Uint16(rec.head[10:])) {
				t.Fatalf("channels %d, skip %d, samples %d, %d packets", track.Channels, track.PreSkip, track.Samples, len(track.Packets))
			}
		})
	}
}

func repacked(t testing.TB, in []byte) []byte {
	t.Helper()
	out, err := Repack(in)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func TestReadTakesNothingButWhatRepackWrites(t *testing.T) {
	good := repacked(t, recordingOf(312, 4, []byte{0x08, 1, 2, 3}))
	if _, err := Read(good); err != nil {
		t.Fatal(err)
	}
	stereo := repacked(t, webm(trackList(oneTrack(ident(2, 312), 1)), clusterOf(frames(4, []byte{0x08}))))
	if track, err := Read(stereo); err != nil || track.Channels != 2 {
		t.Fatalf("stereo: %+v, %v", track, err)
	}
	table := bytes.Index(good, []byte("stsz"))
	bigPacket := bytes.Clone(good)
	binary.BigEndian.PutUint32(bigPacket[table+16:], 1<<31)
	noSizes := bytes.Clone(good)
	copy(noSizes[table:], "xxxx")
	shortTable := bytes.Clone(good)
	copy(shortTable[bytes.Index(good, []byte("stsd"))-4:], []byte{0, 0, 0, 8})
	hugeBox := bytes.Clone(good)
	binary.BigEndian.PutUint32(hugeBox, 1<<31)
	emptyBox := bytes.Clone(good)
	binary.BigEndian.PutUint32(emptyBox, 0)
	for name, file := range map[string][]byte{
		"nothing":                  nil,
		"a recording not repacked": recordingOf(312, 4, []byte{0x08}),
		"one byte more":            append(bytes.Clone(good), 0),
		"another box behind it":    append(bytes.Clone(good), box("free", make([]byte, 8))...),
		"a packet size too large":  bigPacket,
		"no packet sizes":          noSizes,
		"a sample table cut short": shortTable,
		"a box longer than all":    hugeBox,
		"a box without a length":   emptyBox,
		"longer than the limit":    make([]byte, MaxBytes+1),
	} {
		if _, err := Read(file); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// Every byte outside the sound counts: there is no field that nobody looks at.
func TestReadLooksAtEveryByte(t *testing.T) {
	good := repacked(t, recordingOf(312, 3, []byte{0x08, 1, 2, 3}))
	for i := range good[:bytes.Index(good, []byte("mdat"))] {
		bad := bytes.Clone(good)
		bad[i] ^= 0x01
		if _, err := Read(bad); err == nil {
			t.Errorf("byte %d changed and accepted", i)
		}
	}
	for n := range len(good) {
		if _, err := Read(good[:n]); err == nil {
			t.Fatalf("cut after %d bytes and accepted", n)
		}
	}
}

func TestReadKeepsTheLimitsOfARecording(t *testing.T) {
	// 20 ms packets: 15,250 of them are the 305 seconds a recording may have.
	written := func(channels byte, n int, frame []byte) []byte {
		rec := &recording{head: opusHeadOf(channels, 0)}
		for range n {
			rec.packets = append(rec.packets, frame)
			rec.samples = append(rec.samples, 960)
			rec.total += 960
		}
		out, err := rec.mp4()
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	packets := func(n int, frame []byte) []byte { return written(1, n, frame) }
	frame := []byte{0x08}
	large := append([]byte{0x08}, make([]byte, maxPacket-1)...)
	if _, err := Read(packets(maxSamples/960, frame)); err != nil {
		t.Fatalf("the longest recording: %v", err)
	}
	for name, file := range map[string][]byte{
		"one packet too long in time": packets(maxSamples/960+1, frame),
		"a packet too large":          packets(1, append([]byte{0x08}, make([]byte, maxPacket)...)),
		"more than 4 MB":              packets(MaxBytes/maxPacket+1, large),
		"three channels":              written(3, 1, frame),
		"a packet without a length":   packets(1, []byte{0x0B, 0}),
	} {
		if _, err := Read(file); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func FuzzRead(f *testing.F) {
	for _, name := range []string{"testdata/chromium.webm", "testdata/firefox.webm"} {
		in, err := os.ReadFile(name)
		if err != nil {
			f.Fatal(err)
		}
		f.Add(repacked(f, in))
	}
	f.Add(repacked(f, recordingOf(312, 3, []byte{0x08})))
	f.Fuzz(func(t *testing.T, in []byte) {
		track, err := Read(in)
		if err != nil {
			return
		}
		sum := 0
		for _, p := range track.Packets {
			sum += int(opusSamples(p))
		}
		if sum != track.Samples || sum > maxSamples || track.PreSkip >= sum || len(in) > MaxBytes {
			t.Fatalf("samples %d, packets say %d, skip %d", track.Samples, sum, track.PreSkip)
		}
	})
}
