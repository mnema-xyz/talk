//go:build integration

package talknotice

import "testing"

// ShutForTests shuts the feature and returns the function that opens it again.
// It exists only with the "integration" build tag and refuses to run outside a
// test binary.
func ShutForTests() (restore func()) {
	if !testing.Testing() {
		panic("talknotice: ShutForTests called outside a test binary")
	}
	was := shut.Swap(true)
	return func() { shut.Store(was) }
}
