package voicefile

import "encoding/binary"

// mp4 writes one sound track. The layout is the one measured to report the
// packet length, with the pre-skip, in Chromium, Firefox and WebKit: an
// edit list starts playback after the encoder delay, and the movie header
// carries that shorter length.
func (r *recording) mp4() ([]byte, error) {
	skip := binary.LittleEndian.Uint16(r.head[10:])
	if uint64(skip) >= r.total {
		return nil, ErrNotRecording
	}
	dur := uint32(r.total)
	runs, nRuns := sampleRuns(r.samples)
	sizes := sampleSizes(r.packets)
	entry := opusEntry(uint16(r.head[9]), skip)
	n := uint32(len(r.packets))
	file := ftyp()
	off := uint32(len(file) + len(movie(entry, runs, sizes, nRuns, n, dur, uint32(skip), 0)) + 8)
	file = append(file, movie(entry, runs, sizes, nRuns, n, dur, uint32(skip), off)...)
	file = append(file, box("mdat", packetBytes(r.packets))...)
	if len(file) > maxOutput {
		return nil, ErrNotRecording
	}
	return file, nil
}

func packetBytes(packets [][]byte) []byte {
	n := 0
	for _, p := range packets {
		n += len(p)
	}
	out := make([]byte, n)
	o := 0
	for _, p := range packets {
		o += copy(out[o:], p)
	}
	return out
}

func sampleRuns(samples []uint32) ([]byte, uint32) {
	runs := make([]byte, 0, 8)
	var n uint32
	for i := 0; i < len(samples); {
		j := i + 1
		for j < len(samples) && samples[j] == samples[i] {
			j++
		}
		runs = append(runs, put32(uint32(j-i), samples[i])...)
		n++
		i = j
	}
	return runs, n
}

func sampleSizes(packets [][]byte) []byte {
	out := make([]byte, 4*len(packets))
	for i, p := range packets {
		binary.BigEndian.PutUint32(out[i*4:], uint32(len(p)))
	}
	return out
}

func opusEntry(channels, skip uint16) []byte {
	dops := box("dOps", []byte{0, byte(channels)}, put16(skip), put32(48000), put16(0), []byte{0})
	return box("Opus", make([]byte, 6), put16(1), make([]byte, 8), put16(channels, 16, 0, 0), put32(48000<<16), dops)
}

// ftyp does not name the brand "M4A ": Apple's AudioToolbox, which Safari's
// Web Audio reads files with, refuses Opus under it.
func ftyp() []byte {
	return box("ftyp", []byte("isom"), put32(0), []byte("isommp42mp41"))
}

func movie(entry, runs, sizes []byte, nRuns, n, dur, skip, off uint32) []byte {
	stbl := box("stbl",
		box("stsd", put32(0, 1), entry),
		box("stts", put32(0, nRuns), runs),
		box("stsc", put32(0, 1, 1, n, 1)),
		box("stsz", put32(0, 0, n), sizes),
		box("stco", put32(0, 1, off)),
	)
	minf := box("minf",
		box("smhd", put32(0, 0)),
		box("dinf", box("dref", put32(0, 1), box("url ", put32(1)))),
		stbl,
	)
	mdia := box("mdia",
		box("mdhd", put32(0, 0, 0, 48000, dur), put16(0x55C4, 0)),
		box("hdlr", put32(0, 0), []byte("soun"), make([]byte, 13)),
		minf,
	)
	matrix := put32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000)
	trak := box("trak",
		box("tkhd", put32(7, 0, 0, 1, 0, dur, 0, 0), put16(0, 0, 0x100, 0), matrix, put32(0, 0)),
		box("edts", box("elst", put32(0, 1, dur-skip, skip, 0x10000))),
		mdia,
	)
	return box("moov",
		box("mvhd", put32(0, 0, 0, 48000, dur-skip, 0x10000), put16(0x100, 0), put32(0, 0), matrix, make([]byte, 24), put32(2)),
		trak,
	)
}

func box(typ string, parts ...[]byte) []byte {
	n := 8
	for _, p := range parts {
		n += len(p)
	}
	out := make([]byte, n)
	copy(out[4:], typ)
	o := 8
	for _, p := range parts {
		o += copy(out[o:], p)
	}
	binary.BigEndian.PutUint32(out[:4], uint32(n))
	return out
}

func put32(v ...uint32) []byte {
	out := make([]byte, 4*len(v))
	for i, x := range v {
		binary.BigEndian.PutUint32(out[i*4:], x)
	}
	return out
}

func put16(v ...uint16) []byte {
	out := make([]byte, 2*len(v))
	for i, x := range v {
		binary.BigEndian.PutUint16(out[i*2:], x)
	}
	return out
}
