package voicefile

import (
	"bytes"
	"testing"
)

func TestRefusesWhatIsNotOneOpusTrack(t *testing.T) {
	frame := []byte{0x08}
	ok := recordingOf(0, 1, frame)
	huge := make([]byte, maxPacket+1)
	huge[0] = 0x08
	second := webm(trackList(oneTrack(ident(1, 0), 1), oneTrack(ident(1, 0), 2)), clusterOf(simple(1, 0x80, frame)))
	otherNumber := webm(trackList(oneTrack(ident(1, 0), 1)), clusterOf(append(simple(1, 0x80, frame), simple(2, 0x80, frame)...)))
	laced := webm(trackList(oneTrack(ident(1, 0), 1)), clusterOf(simple(1, 0x02, frame)))
	video := []byte{0x83}
	videoTrack := el([]byte{0xAE}, append(el(video, []byte{1}), el([]byte{0x86}, []byte("A_OPUS"))...))
	vorbis := el([]byte{0xAE}, append(el([]byte{0x83}, []byte{2}), el([]byte{0x86}, []byte("A_VORBIS"))...))
	lying := append(ebml(), el([]byte{0xA3}, nil)...)
	lying = lying[:len(lying)-1] // drop the honest size
	lying = append(lying, 0x10, 0x7F, 0xFF, 0xFF)
	unknownBlock := append(ebml(), 0xA3, 0xFF, 0x81, 0, 0, 0x80, 0x08)
	cutMagic := append([]byte{0x1A, 0x45, 0xDF}, bytes.Repeat([]byte{0xA0}, 20)...)
	tooBig := make([]byte, MaxBytes+1)
	copy(tooBig, ebml())
	longSkip := recordingOf(1000, 1, []byte{0x80})
	noHead := webm(trackList(el([]byte{0xAE}, el([]byte{0x83}, []byte{2}))), clusterOf(simple(1, 0x80, frame)))
	twoHeads := el([]byte{0xAE}, append(append(el([]byte{0x83}, []byte{2}), el([]byte{0x86}, []byte("A_OPUS"))...),
		append(el([]byte{0x63, 0xA2}, ident(1, 0)), el([]byte{0x63, 0xA2}, ident(1, 0))...)...))
	// Nine bytes whose last eight are the value 2. A reader that keeps only
	// the last eight would call this audio and then accept the file.
	longType := el([]byte{0xAE}, append(append(el([]byte{0x83}, []byte{0, 0, 0, 0, 0, 0, 0, 0, 2}), el([]byte{0x86}, []byte("A_OPUS"))...), el([]byte{0x63, 0xA2}, ident(1, 0))...))
	zero := append(ebml(), 0x00)
	cases := []struct {
		name string
		in   []byte
	}{
		{"empty", nil},
		{"ogg", []byte("OggS")},
		{"mp4", []byte{0, 0, 0, 0x18, 'f', 't', 'y', 'p'}},
		{"cut magic", cutMagic},
		{"too big", tooBig},
		{"second track", second},
		{"block on another track", otherNumber},
		{"lacing", laced},
		{"video track", webm(trackList(videoTrack), clusterOf(simple(1, 0x80, frame)))},
		{"vorbis", webm(trackList(vorbis), clusterOf(simple(1, 0x80, frame)))},
		{"lying size", lying},
		{"unknown block size", unknownBlock},
		{"pre-skip longer than the sound", longSkip},
		{"no opus head", noHead},
		{"two opus heads", webm(trackList(twoHeads), clusterOf(simple(1, 0x80, frame)))},
		{"track type longer than eight bytes", webm(trackList(longType), clusterOf(simple(1, 0x80, frame)))},
		{"zero in the header", zero},
		{"packet over 1500", webm(trackList(oneTrack(ident(1, 0), 1)), clusterOf(simple(1, 0x80, huge)))},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) { refused(t, c.in) })
	}
	if _, err := Repack(ok); err != nil {
		t.Fatal(err)
	}
}

func TestCutAnywhereStaysInsideTheLimits(t *testing.T) {
	in := testdata(t, "chromium.webm")
	for i := range in {
		out, err := Repack(in[:i])
		if err != nil {
			if out != nil {
				t.Fatalf("cut %d returned bytes and an error", i)
			}
			continue
		}
		pk, dur := mustPackets(t, out)
		if len(pk) > maxPackets || dur > maxSamples || len(out) > maxOutput {
			t.Fatalf("cut %d: packets %d duration %d bytes %d", i, len(pk), dur, len(out))
		}
		for _, p := range pk {
			if len(p) == 0 || len(p) > maxPacket {
				t.Fatalf("cut %d: packet of %d", i, len(p))
			}
		}
	}
}

func TestUnknownClusterAndVoidAreRead(t *testing.T) {
	void := el([]byte{0xEC}, []byte("not copied"))
	rest := append(void, simple(1, 0x80, []byte{0x08})...)
	cluster := append([]byte{0x1F, 0x43, 0xB6, 0x75, 0xFF}, rest...)
	in := webm(trackList(oneTrack(ident(1, 0), 1)), cluster)
	out, err := Repack(in)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := mustPackets(t, out)
	if len(got) != 1 || bytes.Contains(out, []byte("not copied")) {
		t.Fatal("void was kept or the packet was lost")
	}
}

func TestTooMuchSound(t *testing.T) {
	// 120 ms packets. One more than maxSamples / 5760 is over the length.
	n := maxSamples/5760 + 1
	refused(t, recordingOf(0, n, []byte{0x1B, 2}))
}
