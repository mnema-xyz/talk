package voicefile

import (
	"bytes"
	"encoding/binary"
)

func el(id, body []byte) []byte {
	out := append(append([]byte{}, id...), vintLen(len(body))...)
	return append(out, body...)
}

func vintLen(n int) []byte {
	switch {
	case n < 127:
		return []byte{0x80 | byte(n)}
	case n < 0x3FFF:
		return []byte{0x40 | byte(n>>8), byte(n)}
	case n < 0x1FFFFF:
		return []byte{0x20 | byte(n>>16), byte(n >> 8), byte(n)}
	default:
		return []byte{0x10 | byte(n>>24), byte(n >> 16), byte(n >> 8), byte(n)}
	}
}

func ebml() []byte {
	return el([]byte{0x1A, 0x45, 0xDF, 0xA3}, el([]byte{0x42, 0x82}, []byte("webm")))
}

func ident(channels byte, skip uint16) []byte {
	h := make([]byte, 19)
	copy(h, "OpusHead")
	h[8] = 1
	h[9] = channels
	binary.LittleEndian.PutUint16(h[10:], skip)
	binary.LittleEndian.PutUint32(h[12:], 48000)
	return h
}

func oneTrack(h []byte, number byte) []byte {
	body := el([]byte{0xD7}, []byte{number})
	body = append(body, el([]byte{0x83}, []byte{2})...)
	body = append(body, el([]byte{0x86}, []byte("A_OPUS"))...)
	body = append(body, el([]byte{0x63, 0xA2}, h)...)
	return el([]byte{0xAE}, body)
}

func trackList(entries ...[]byte) []byte {
	return el([]byte{0x16, 0x54, 0xAE, 0x6B}, bytes.Join(entries, nil))
}

func simple(track, flags byte, frame []byte) []byte {
	body := append([]byte{0x80 | track, 0, 0, flags}, frame...)
	return el([]byte{0xA3}, body)
}

func grouped(track byte, frame []byte) []byte {
	body := append([]byte{0x80 | track, 0, 0, 0}, frame...)
	block := el([]byte{0xA1}, body)
	return el([]byte{0xA0}, block)
}

func clusterOf(blocks []byte) []byte {
	return el([]byte{0x1F, 0x43, 0xB6, 0x75}, blocks)
}

func webm(trackBody, clusterBody []byte) []byte {
	return append(ebml(), el([]byte{0x18, 0x53, 0x80, 0x67}, append(append([]byte{}, trackBody...), clusterBody...))...)
}

func frames(n int, frame []byte) []byte {
	block := simple(1, 0x80, frame)
	return bytes.Repeat(block, n)
}

func recordingOf(skip uint16, n int, frame []byte) []byte {
	return webm(trackList(oneTrack(ident(1, skip), 1)), clusterOf(frames(n, frame)))
}
