package voicefile

// opusSamples is the duration of one Opus packet in samples at 48 kHz.
// RFC 6716, section 3.1: the TOC byte at the front says the frame size
// and how many frames the packet holds. A packet is at most 120 ms.
func opusSamples(p []byte) uint32 {
	if len(p) == 0 {
		return 0
	}
	frame := frameSamples(p[0] >> 3)
	switch p[0] & 3 {
	case 0:
		return frame
	case 1, 2:
		return 2 * frame
	default:
		return manyFrames(p, frame)
	}
}

func frameSamples(config byte) uint32 {
	switch {
	case config < 12:
		return [...]uint32{480, 960, 1920, 2880}[config&3]
	case config < 16:
		return [...]uint32{480, 960}[config&1]
	default:
		return 120 << (config & 3)
	}
}

func manyFrames(p []byte, frame uint32) uint32 {
	if len(p) < 2 {
		return 0
	}
	n := uint32(p[1] & 63)
	if n == 0 || frame*n > 5760 {
		return 0
	}
	return frame * n
}
