package media

import (
	"bytes"
	"testing"
)

// mp3Frames is n frames with the given header and otherwise silent data.
func mp3Frames(n, size int, header ...byte) []byte {
	return bytes.Repeat(append(header, make([]byte, size-len(header))...), n)
}

func TestAnMP3WithoutATagIsAccepted(t *testing.T) {
	for name, data := range map[string][]byte{
		"128 kbit/s, 44.1 kHz":           mp3Frames(3, 417, 0xFF, 0xFB, 0x90, 0x64),
		"128 kbit/s, 44.1 kHz, padded":   mp3Frames(3, 418, 0xFF, 0xFB, 0x92, 0x64),
		"320 kbit/s, 48 kHz":             mp3Frames(3, 960, 0xFF, 0xFB, 0xE4, 0x64),
		"MPEG-2, 64 kbit/s, 22.05 kHz":   mp3Frames(3, 208, 0xFF, 0xF3, 0x80, 0x64),
		"MPEG-2.5, 8 kbit/s, 8 kHz":      mp3Frames(8, 72, 0xFF, 0xE3, 0x18, 0xC4),
		"with checksum":                  mp3Frames(3, 417, 0xFF, 0xFA, 0x90, 0x64),
		"shorter than its second header": mp3Frames(1, 417, 0xFF, 0xFB, 0x90, 0x64),
	} {
		head := data[:min(len(data), 512)]
		if got, err := reconcileMIME("audio/mpeg", head, allowedMIME, false); err != nil || got != "audio/mpeg" {
			t.Errorf("%s: %q, %v", name, got, err)
		}
		if got, err := reconcileMIME("application/octet-stream", head, allowedMIME, false); err != nil || got != "application/octet-stream" {
			t.Errorf("%s, not declared as audio: %q, %v", name, got, err)
		}
	}
}

func TestOtherBytesDeclaredAsMP3AreRefused(t *testing.T) {
	for name, data := range map[string][]byte{
		"zeros":                       make([]byte, 512),
		"text":                        textBytes,
		"html":                        htmlBytes,
		"AAC":                         mp3Frames(3, 417, 0xFF, 0xF1, 0x90, 0x64),
		"reserved version":            mp3Frames(3, 417, 0xFF, 0xEB, 0x90, 0x64),
		"no bit rate":                 mp3Frames(3, 417, 0xFF, 0xFB, 0x00, 0x64),
		"no sample rate":              mp3Frames(3, 417, 0xFF, 0xFB, 0x9C, 0x64),
		"one header, then other data": append(mp3Frames(1, 417, 0xFF, 0xFB, 0x90, 0x64), bytes.Repeat([]byte{1}, 95)...),
		"cut inside the header":       {0xFF, 0xFB, 0x90},
	} {
		if got, err := reconcileMIME("audio/mpeg", data, allowedMIME, false); err == nil {
			t.Errorf("%s was accepted as %q", name, got)
		}
	}
}
