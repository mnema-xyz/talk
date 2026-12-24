package media

// Bit rates (kbit/s) of the Layer III frames of MPEG-1, and of MPEG-2 and 2.5,
// by the index in the frame header; 0 is one no encoder writes.
var (
	mp3Rates1 = [16]int{0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0}
	mp3Rates2 = [16]int{0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0}
	mp3Hertz  = [4]int{44100, 48000, 32000, 0} // of MPEG-1; halved for 2, quartered for 2.5
)

// startsWithMP3Frame reports whether b begins with an MPEG Layer III frame, as
// an MP3 without an ID3 tag does. When the next frame starts inside b, it has
// to be one too.
func startsWithMP3Frame(b []byte) bool {
	n := mp3FrameLen(b)
	return n > 0 && (len(b) < n+4 || mp3FrameLen(b[n:]) > 0)
}

// mp3FrameLen is the length of the Layer III frame b starts with, or 0.
func mp3FrameLen(b []byte) int {
	if len(b) < 4 || b[0] != 0xFF || b[1]&0xE0 != 0xE0 || b[1]&0x06 != 0x02 {
		return 0 // no sync word, or another layer
	}
	rates, hertz, samples := mp3Rates2, mp3Hertz[b[2]>>2&3], 72
	switch b[1] >> 3 & 3 {
	case 3: // MPEG-1
		rates, samples = mp3Rates1, 144
	case 2: // MPEG-2
		hertz /= 2
	case 0: // MPEG-2.5
		hertz /= 4
	default:
		return 0
	}
	rate := rates[b[2]>>4]
	if rate == 0 || hertz == 0 {
		return 0
	}
	return samples*1000*rate/hertz + int(b[2]>>1&1)
}
