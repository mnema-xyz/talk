package voicefile

import (
	"encoding/binary"
	"errors"
	"testing"
)

func packetsOf(file []byte) ([][]byte, uint32, error) {
	var mdat, stsz []byte
	var dur uint32
	var sawDur, sawSz bool
	err := walkBoxes(file, 0, func(typ string, payload []byte) error {
		switch typ {
		case "mvhd":
			if len(payload) < 20 {
				return ErrNotRecording
			}
			dur = binary.BigEndian.Uint32(payload[16:20])
			sawDur = true
		case "stsz":
			stsz = payload
			sawSz = true
		case "mdat":
			mdat = payload
		}
		return nil
	})
	if err != nil || !sawDur || !sawSz {
		return nil, 0, ErrNotRecording
	}
	sizes, err := sampleSizesOf(stsz)
	if err != nil {
		return nil, 0, err
	}
	out := make([][]byte, len(sizes))
	o := 0
	for i, n := range sizes {
		if n > len(mdat)-o {
			return nil, 0, ErrNotRecording
		}
		out[i] = mdat[o : o+n]
		o += n
	}
	if o != len(mdat) {
		return nil, 0, ErrNotRecording
	}
	return out, dur, nil
}

func sampleSizesOf(stsz []byte) ([]int, error) {
	if len(stsz) < 12 {
		return nil, ErrNotRecording
	}
	count := binary.BigEndian.Uint32(stsz[8:12])
	if count > maxPackets || 12+int(count)*4 != len(stsz) {
		return nil, ErrNotRecording
	}
	out := make([]int, count)
	for i := range out {
		out[i] = int(binary.BigEndian.Uint32(stsz[12+4*i:]))
	}
	return out, nil
}

func walkBoxes(b []byte, depth int, fn func(string, []byte) error) error {
	if depth > 6 {
		return errors.New("box nest")
	}
	for len(b) > 0 {
		if len(b) < 8 {
			return ErrNotRecording
		}
		n := int(binary.BigEndian.Uint32(b[:4]))
		if n < 8 || n > len(b) {
			return ErrNotRecording
		}
		typ := string(b[4:8])
		payload := b[8:n]
		if err := fn(typ, payload); err != nil {
			return err
		}
		if boxContainer(typ) {
			if err := walkBoxes(payload, depth+1, fn); err != nil {
				return err
			}
		}
		b = b[n:]
	}
	return nil
}

func boxContainer(typ string) bool {
	switch typ {
	case "moov", "trak", "edts", "mdia", "minf", "dinf", "stbl":
		return true
	default:
		return false
	}
}

func samePackets(got, want [][]byte) bool {
	if len(got) != len(want) {
		return false
	}
	for i := range got {
		if string(got[i]) != string(want[i]) {
			return false
		}
	}
	return true
}

func mustPackets(t *testing.T, file []byte) ([][]byte, uint32) {
	t.Helper()
	pk, dur, err := packetsOf(file)
	if err != nil {
		t.Fatal(err)
	}
	return pk, dur
}
