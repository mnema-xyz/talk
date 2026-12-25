package voicefile

import "bytes"

// Element ids, with the length bits still set, as they are stored.
const (
	idSegment    = 0x18538067
	idCluster    = 0x1F43B675
	idTracks     = 0x1654AE6B
	idTrackEntry = 0xAE
	idBlockGroup = 0xA0
	idSimple     = 0xA3
	idBlock      = 0xA1
	idPrivate    = 0x63A2
	idCodec      = 0x86
	idTrackType  = 0x83
)

var ebmlMagic = []byte{0x1A, 0x45, 0xDF, 0xA3}

// recording is one Opus track. packets alias the input until mp4 copies them.
type recording struct {
	head    []byte
	packets [][]byte
	samples []uint32
	total   uint64
	track   uint64
	tracks  int
	opus    bool
	audio   bool
}

func readRecording(in []byte) (*recording, error) {
	if len(in) < len(ebmlMagic) || len(in) > MaxBytes || !bytes.Equal(in[:len(ebmlMagic)], ebmlMagic) {
		return nil, ErrNotRecording
	}
	rec := &recording{}
	if err := rec.walk(in); err != nil {
		return nil, err
	}
	if !rec.complete() {
		return nil, ErrNotRecording
	}
	return rec, nil
}

func (r *recording) complete() bool {
	return r.tracks == 1 && r.audio && r.opus && opusHead(r.head) && len(r.packets) > 0
}

// walk reads the file from front to back in one loop. A container contributes
// only its header, so its children are the next elements. Nothing calls
// itself, and a nest as deep as the file cannot grow the stack. The declared
// size of a container is ignored. Any other size is used only when it fits
// in the bytes still left, and those bytes are sliced, never allocated.
func (r *recording) walk(b []byte) error {
	for len(b) > 0 {
		id, n, _ := vint(b, true)
		size, m, unknown := vint(b[n:], false)
		if n == 0 || m == 0 {
			return ErrNotRecording
		}
		b = b[n+m:]
		if container(id) {
			if err := r.enter(id); err != nil {
				return err
			}
			continue
		}
		if unknown || size > uint64(len(b)) {
			return ErrNotRecording
		}
		if err := r.take(id, b[:size]); err != nil {
			return err
		}
		b = b[size:]
	}
	return nil
}

func container(id uint64) bool {
	switch id {
	case idSegment, idCluster, idTracks, idTrackEntry, idBlockGroup:
		return true
	default:
		return false
	}
}

func (r *recording) enter(id uint64) error {
	if id != idTrackEntry {
		return nil
	}
	r.tracks++
	if r.tracks > 1 {
		return ErrNotRecording
	}
	return nil
}

func (r *recording) take(id uint64, body []byte) error {
	switch id {
	case idPrivate:
		return r.private(body)
	case idCodec:
		return r.codec(body)
	case idTrackType:
		return r.trackType(body)
	case idSimple, idBlock:
		return r.block(body)
	default:
		return nil
	}
}

func (r *recording) private(body []byte) error {
	if r.head != nil || !opusHead(body) {
		return ErrNotRecording
	}
	r.head = append([]byte(nil), body...)
	return nil
}

func (r *recording) codec(body []byte) error {
	if r.opus || string(body) != "A_OPUS" {
		return ErrNotRecording
	}
	r.opus = true
	return nil
}

func (r *recording) trackType(body []byte) error {
	if r.audio || !unsignedIs(body, 2) {
		return ErrNotRecording
	}
	r.audio = true
	return nil
}

func unsignedIs(b []byte, want uint64) bool {
	if len(b) == 0 || len(b) > 8 {
		return false
	}
	var v uint64
	for _, c := range b {
		v = v<<8 | uint64(c)
	}
	return v == want
}

// opusHead is the 19-byte identification header of mapping family 0:
// one or two channels, version 1. A wider mapping is a different header.
func opusHead(h []byte) bool {
	return len(h) == 19 && string(h[:8]) == "OpusHead" && h[8] == 1 && h[9] >= 1 && h[9] <= 2 && h[18] == 0
}

func (r *recording) block(b []byte) error {
	track, n, _ := vint(b, false)
	if n == 0 || track == 0 || len(b) < n+4 || b[n+2]&0x06 != 0 {
		return ErrNotRecording
	}
	if r.track == 0 {
		r.track = track
	} else if r.track != track {
		return ErrNotRecording
	}
	return r.add(b[n+3:])
}

// add takes the next packet of the track.
func (r *recording) add(p []byte) error {
	samples := opusSamples(p)
	if len(p) > maxPacket || samples == 0 || r.total+uint64(samples) > maxSamples {
		return ErrNotRecording
	}
	r.total += uint64(samples)
	r.packets = append(r.packets, p)
	r.samples = append(r.samples, samples)
	return nil
}

// vint reads one EBML integer. keep reports an element id, whose length
// bits stay set. Without keep, a value of all ones means the size is unknown.
// A leading zero is not an integer: the length marker is missing, and the
// scan stops instead of walking a zero mask forever.
func vint(b []byte, keep bool) (v uint64, n int, unknown bool) {
	if len(b) == 0 || b[0] == 0 {
		return 0, 0, false
	}
	n = 1
	for mask := byte(0x80); b[0]&mask == 0 && n < 8; mask >>= 1 {
		n++
	}
	if b[0]&(0x80>>uint(n-1)) == 0 || len(b) < n {
		return 0, 0, false
	}
	v = uint64(b[0])
	if !keep {
		v &^= 1 << (8 - uint(n))
	}
	for _, c := range b[1:n] {
		v = v<<8 | uint64(c)
	}
	unknown = !keep && v == (uint64(1)<<(7*uint(n)))-1
	return v, n, unknown
}
