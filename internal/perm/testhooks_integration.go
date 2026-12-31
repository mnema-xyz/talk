//go:build integration

package perm

import "testing"

// OpenGuestsForTests opens kinds of guest links for the snapshots loaded from
// now on and returns the function that shuts them again. It exists only with
// the "integration" build tag and refuses to run outside a test binary.
func OpenGuestsForTests(o GuestsOpen) (restore func()) {
	if !testing.Testing() {
		panic("perm: OpenGuestsForTests called outside a test binary")
	}
	was := guestsOpenInTests.Swap(&o)
	return func() { guestsOpenInTests.Store(was) }
}
