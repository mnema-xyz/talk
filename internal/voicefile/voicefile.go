// Package voicefile repacks a voice recording from the WebM/Opus that
// Chromium, Firefox and Safari 18.4 record into a plain MP4 with one Opus
// sound track. The packets are copied, not decoded. The length stored in
// the file is the sum of the packet durations minus the encoder pre-skip.
// Nothing else from the recording is kept: no names, no dates, no second track.
package voicefile

import "errors"

// MaxBytes is the largest recording [Repack] reads.
const MaxBytes = 4 << 20

// ErrNotRecording is returned for every file that is not one such recording,
// including a file that breaks a limit.
var ErrNotRecording = errors.New("not a voice recording")

const (
	// Five minutes at 48 kHz, plus five seconds so a recording that stops
	// at 5:00 still fits with the encoder pre-skip and a final frame.
	maxSamples = 48000 * 305

	// The largest Opus packet copied into the file.
	maxPacket = 1500

	// Safari 18.4 records a 2.5 ms frame, the shortest Opus frame.
	// Firefox records 20 ms and Chromium 60 ms packets, which is fewer.
	// This is how many 2.5 ms frames fit into maxSamples.
	maxPackets = maxSamples / 120

	// The MP4 is the packets plus a few bytes of table per packet.
	maxOutput = 8 << 20
)

// Repack reads a WebM/Opus recording and returns a plain MP4. in is not
// kept. A file longer than [MaxBytes], a second track, laced frames, a
// size that does not fit, or anything that is not one Opus track is refused.
func Repack(in []byte) ([]byte, error) {
	rec, err := readRecording(in)
	if err != nil {
		return nil, err
	}
	return rec.mp4()
}
