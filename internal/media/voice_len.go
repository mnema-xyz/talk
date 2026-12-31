package media

import (
	"encoding/binary"
	"errors"
)

// errVoiceShape is an MP4 our repack did not write.
var errVoiceShape = errors.New("voice mp4 shape")

// maxVoiceMS is the longest voice message: the five minutes a recorder takes
// and the five seconds voicefile allows on top, because no recorder stops on
// the exact packet. 0119 holds media.voice_ms to the same number.
const maxVoiceMS = 305000

// voiceDurationMS reads the playback length from the mvhd our writer stores:
// version 0, timescale, then the duration in samples (the packet sum minus
// the encoder pre-skip).
func voiceDurationMS(mp4 []byte) (int, error) {
	moov, err := findBox(mp4, "moov")
	if err != nil {
		return 0, err
	}
	mvhd, err := findBox(moov, "mvhd")
	if err != nil {
		return 0, err
	}
	if len(mvhd) < 20 || mvhd[0] != 0 {
		return 0, errVoiceShape
	}
	scale := binary.BigEndian.Uint32(mvhd[12:16])
	dur := binary.BigEndian.Uint32(mvhd[16:20])
	if scale == 0 || dur == 0 {
		return 0, errVoiceShape
	}
	ms := int(uint64(dur) * 1000 / uint64(scale))
	if ms <= 0 || ms > maxVoiceMS {
		return 0, errVoiceShape
	}
	return ms, nil
}

// findBox returns the body of the first box of typ in b. It does not walk
// into boxes: the caller passes moov's body to find mvhd.
func findBox(b []byte, typ string) ([]byte, error) {
	for len(b) >= 8 {
		n := int(binary.BigEndian.Uint32(b[:4]))
		if n < 8 || n > len(b) {
			return nil, errVoiceShape
		}
		if string(b[4:8]) == typ {
			return b[8:n], nil
		}
		b = b[n:]
	}
	return nil, errVoiceShape
}
