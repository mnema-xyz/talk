package core

import (
	"sync/atomic"
	"testing"
)

// voiceMessages is the messages.voice flag. It stays off until a later step
// lists the feature. While it is off, the voice route answers like a page
// that does not exist and no answer carries a voice field.
var voiceMessages atomic.Bool

// VoiceMessagesOn reports whether voice messages are served.
func VoiceMessagesOn() bool { return voiceMessages.Load() }

// SetVoiceMessagesForTests turns voice messages on or off and returns the
// function that restores the previous value. A test that calls it must not
// run in parallel with one that reads the flag.
func SetVoiceMessagesForTests(on bool) func() {
	if !testing.Testing() {
		panic("core: SetVoiceMessagesForTests outside a test")
	}
	was := voiceMessages.Swap(on)
	return func() { voiceMessages.Store(was) }
}
