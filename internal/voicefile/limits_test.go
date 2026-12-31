package voicefile

import "testing"

// Each case differs from an accepted recording in one thing only, so that a
// refusal can have no other reason.
func TestRefusesOneWrongThing(t *testing.T) {
	frame := []byte{0x08}
	head := func(at int, v byte) []byte {
		h := ident(1, 0)
		h[at] = v
		return webm(trackList(oneTrack(h, 1)), clusterOf(simple(1, 0x80, frame)))
	}
	entry := func(parts ...[]byte) []byte {
		var body []byte
		for _, p := range parts {
			body = append(body, p...)
		}
		return webm(trackList(el([]byte{0xAE}, body)), clusterOf(simple(1, 0x80, frame)))
	}
	kind := el([]byte{0x83}, []byte{2})
	codec := el([]byte{0x86}, []byte("A_OPUS"))
	private := el([]byte{0x63, 0xA2}, ident(1, 0))
	full := make([]byte, maxPacket)
	full[0] = 0x08
	void := func(total int) []byte {
		file := recordingOf(0, 1, frame)
		n := total - len(file) - 5
		size := []byte{0xEC, 0x10 | byte(n>>24), byte(n >> 16), byte(n >> 8), byte(n)}
		return append(append(file, size...), make([]byte, n)...)
	}
	for name, in := range map[string][]byte{
		"plain":                    head(8, 1),
		"two channels":             head(9, 2),
		"all parts":                entry(kind, codec, private),
		"exactly the largest size": void(MaxBytes),
		"one sample left":          recordingOf(959, 1, frame),
		"largest packet":           webm(trackList(oneTrack(ident(1, 0), 1)), clusterOf(simple(1, 0x80, full))),
	} {
		if _, err := Repack(in); err != nil {
			t.Errorf("%s was refused", name)
		}
	}
	over := make([]byte, maxPacket+1)
	over[0] = 0x08
	for name, in := range map[string][]byte{
		"one byte too large":              void(MaxBytes + 1),
		"nothing left after the pre-skip": recordingOf(960, 1, frame),
		"packet over 1500":                webm(trackList(oneTrack(ident(1, 0), 1)), clusterOf(simple(1, 0x80, over))),
		"header version":                  head(8, 2),
		"opus name":                       head(0, 'X'),
		"no channel":                      head(9, 0),
		"three channels":                  head(9, 3),
		"channel mapping":                 head(18, 1),
		"header too long":                 webm(trackList(oneTrack(append(ident(1, 0), 0), 1)), clusterOf(simple(1, 0x80, frame))),
		"no track type":                   entry(codec, private),
		"no codec":                        entry(kind, private),
		"no header":                       entry(kind, codec),
		"video":                           entry(el([]byte{0x83}, []byte{1}), codec, private),
		"vorbis":                          entry(kind, el([]byte{0x86}, []byte("A_VORBIS")), private),
		"empty second track":              webm(trackList(oneTrack(ident(1, 0), 1), el([]byte{0xAE}, nil)), clusterOf(simple(1, 0x80, frame))),
		"no track entry":                  webm(trackList(kind, codec, private), clusterOf(simple(1, 0x80, frame))),
		"fixed-size lacing":               webm(trackList(oneTrack(ident(1, 0), 1)), clusterOf(simple(1, 0x04, frame))),
		"no file header":                  recordingOf(0, 1, frame)[len(ebml()):],
		"cut after an element id":         append(recordingOf(0, 1, frame), 0xEC),
		"block shorter than its header":   append(recordingOf(0, 1, frame), el([]byte{0xA3}, []byte{0x81, 0, 0})...),
		"block of unknown size":           append(recordingOf(0, 1, frame), append([]byte{0xA3, 0xFF, 0x81, 0, 0, 0x80, 0x08}, make([]byte, 122)...)...),
		"track number zero":               webm(trackList(oneTrack(ident(1, 0), 1)), clusterOf(simple(0, 0x80, frame))),
		"two track types":                 entry(kind, kind, codec, private),
		"two codecs":                      entry(kind, codec, codec, private),
		"packet of no frames": webm(trackList(oneTrack(ident(1, 0), 1)),
			clusterOf(append(simple(1, 0x80, frame), simple(1, 0x80, []byte{0x0B, 0})...))),
	} {
		if _, err := Repack(in); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
}
