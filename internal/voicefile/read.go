package voicefile

import (
	"bytes"
	"encoding/binary"
)

// Track is the sound of a file that [Repack] wrote. Packets alias the file.
type Track struct {
	// Channels is 1 or 2.
	Channels int
	// PreSkip is how many samples at 48 kHz a player drops from the start.
	PreSkip int
	// Samples is the length at 48 kHz, the pre-skip included.
	Samples int
	Packets [][]byte
}

// Read is the way back from [Repack]. It takes only a file that Repack
// writes, byte for byte: it picks out the packets and the two fields of the
// header, holds them against the same limits, writes the file once more and
// compares. So nothing in the file needs a rule of its own, and a file from
// anywhere else is refused, however close it comes. A file longer than
// [MaxBytes] is refused too.
func Read(file []byte) (*Track, error) {
	if len(file) > MaxBytes {
		return nil, ErrNotRecording
	}
	rec, err := readMovie(file)
	if err != nil {
		return nil, err
	}
	again, err := rec.mp4()
	if err != nil || !bytes.Equal(again, file) {
		return nil, ErrNotRecording
	}
	return &Track{
		Channels: int(rec.head[9]),
		PreSkip:  int(binary.LittleEndian.Uint16(rec.head[10:])),
		Samples:  int(rec.total),
		Packets:  rec.packets,
	}, nil
}

const (
	// Where the channel count and the pre-skip stand in the body of stsd:
	// version and count, the head and the fixed fields of the Opus entry, the
	// head of dOps and its version.
	entryChannels = 8 + 8 + 28 + 8 + 1
	entrySkip     = entryChannels + 1
	// Where the list of packet sizes starts in the body of stsz.
	sizesStart = 12
)

func readMovie(file []byte) (*recording, error) {
	table := boxAt(file, "moov", "trak", "mdia", "minf", "stbl")
	entry, sizes, data := boxAt(table, "stsd"), boxAt(table, "stsz"), boxAt(file, "mdat")
	if len(entry) < entrySkip+2 || len(sizes) < sizesStart {
		return nil, ErrNotRecording
	}
	rec := &recording{head: opusHeadOf(entry[entryChannels], binary.BigEndian.Uint16(entry[entrySkip:]))}
	if !opusHead(rec.head) {
		return nil, ErrNotRecording
	}
	for sizes = sizes[sizesStart:]; len(sizes) >= 4; sizes = sizes[4:] {
		n := binary.BigEndian.Uint32(sizes)
		if uint64(n) > uint64(len(data)) {
			return nil, ErrNotRecording
		}
		if err := rec.add(data[:n]); err != nil {
			return nil, err
		}
		data = data[n:]
	}
	return rec, nil
}

func opusHeadOf(channels byte, skip uint16) []byte {
	head := make([]byte, 19)
	copy(head, "OpusHead\x01")
	head[9] = channels
	binary.LittleEndian.PutUint16(head[10:], skip)
	return head
}

// boxAt returns the body of the first box with each name in turn, one inside
// the other, or nil. It goes exactly as deep as the path is long.
func boxAt(b []byte, path ...string) []byte {
	for _, name := range path {
		b = firstBox(b, name)
	}
	return b
}

func firstBox(b []byte, name string) []byte {
	for len(b) >= 8 {
		n := binary.BigEndian.Uint32(b)
		if n < 8 || uint64(n) > uint64(len(b)) {
			return nil
		}
		if string(b[4:8]) == name {
			return b[8:n]
		}
		b = b[n:]
	}
	return nil
}
