package media

import (
	"context"
	"testing"
)

// The uploads in flight together may take a quarter of the memory, so chat and
// Talks keep running however slowly the files arrive.
func TestUploadsInFlightFitTheMemoryOfTheContainer(t *testing.T) {
	for _, tc := range []struct {
		container     int64
		member, total int
	}{{64 << 20, 4, 8}, {256 << 20, 6, 12}, {1 << 30, 8, 51}, {64 << 30, 8, 64}, {0, 8, 64}} {
		f := NewInFlight(tc.container)
		member := 0
		for ; member < 100; member++ {
			if _, err := f.Acquire(context.Background(), "a"); err != nil {
				break
			}
		}
		if member != tc.member {
			t.Errorf("%d MB: one member runs %d uploads, want %d", tc.container>>20, member, tc.member)
		}
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		total := member
		for i := 0; i < 1000 && total < tc.total; i++ {
			if _, err := f.Acquire(context.Background(), string(rune('b'+i))); err == nil {
				total++
			}
		}
		if _, err := f.Acquire(ctx, "last"); err == nil {
			t.Errorf("%d MB: more than %d uploads run together", tc.container>>20, tc.total)
		}
	}
}
