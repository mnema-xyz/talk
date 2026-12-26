// Package talknotice is "Anna is in the Talk": a member switches on the bell
// of a Talk and is told when somebody waits there. What is stored and the
// member's own settings are here.
package talknotice

import "sync/atomic"

// shut is the switch of the feature, off since its release: when set the routes
// answer as if they did not exist and the watcher does nothing. Only
// integration tests change it (ShutForTests).
var shut atomic.Bool

// IsOpen reports whether the Talk notice feature is open.
func IsOpen() bool { return !shut.Load() }

func isOpen() bool { return !shut.Load() }

// namedByDefault says whether a member who never touched the switch may be
// named in a notice. The DEFAULT of talk_notice_prefs.may_be_named (migration
// 0117) says the same.
const namedByDefault = true
