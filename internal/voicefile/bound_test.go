package voicefile

import (
	"runtime"
	"testing"
	"time"
)

func TestFourMegabytesStayBounded(t *testing.T) {
	nest := nestOf(MaxBytes)
	full := fitRecording(MaxBytes)
	if len(nest) != MaxBytes || len(full) == 0 || len(full) > MaxBytes {
		t.Fatalf("nest %d full %d", len(nest), len(full))
	}
	nestTime, nestAlloc := measure(func() { refused(t, nest) })
	fullTime, fullAlloc := measure(func() {
		out, err := Repack(full)
		if err != nil {
			t.Fatal(err)
		}
		if len(out) == 0 || len(out) > maxOutput {
			t.Fatalf("output %d", len(out))
		}
	})
	t.Logf("nest %s alloc %d B; full %d B in %s alloc %d B", nestTime, nestAlloc, len(full), fullTime, fullAlloc)
	// CI runs this with the race detector and coverage, about 100 times slower
	// than the server. A reader that is not linear would need hours.
	if nestTime > time.Minute || fullTime > time.Minute {
		t.Fatalf("nest %s full %s", nestTime, fullTime)
	}
	if nestAlloc > 32<<20 || fullAlloc > 32<<20 {
		t.Fatalf("nest alloc %d full alloc %d", nestAlloc, fullAlloc)
	}
}

func nestOf(n int) []byte {
	head := append(ebml(), []byte{0x18, 0x53, 0x80, 0x67, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF}...)
	out := make([]byte, n)
	copy(out, head)
	for i := len(head); i+1 < n; i += 2 {
		out[i] = 0xA0
		out[i+1] = 0xFF
	}
	return out
}

func fitRecording(limit int) []byte {
	frame := make([]byte, maxPacket)
	frame[0] = 0x08
	block := simple(1, 0x80, frame)
	tr := trackList(oneTrack(ident(1, 0), 1))
	fixed := len(webm(tr, clusterOf(nil)))
	count := (limit - fixed - 16) / len(block)
	var file []byte
	for count > 0 {
		file = webm(tr, clusterOf(bytesRepeat(block, count)))
		if len(file) <= limit {
			return file
		}
		count--
	}
	return nil
}

func bytesRepeat(b []byte, n int) []byte {
	out := make([]byte, len(b)*n)
	for o := 0; o < len(out); o += len(b) {
		copy(out[o:], b)
	}
	return out
}

func measure(fn func()) (time.Duration, uint64) {
	fn()
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	start := time.Now()
	fn()
	elapsed := time.Since(start)
	runtime.ReadMemStats(&after)
	return elapsed, after.TotalAlloc - before.TotalAlloc
}
