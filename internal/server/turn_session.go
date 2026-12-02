package server

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/internal/turnrelay"
)

// wireTURN installs the built-in TURN relay's checks, when it runs: the member
// may join voice, and the session a credential was handed to is still signed
// in.
func (c *components) wireTURN(relay *turnrelay.Server) {
	if relay == nil {
		return
	}
	relay.SetRelayCheck(c.mayJoinVoice)
	relay.SetSessionCheck(c.turnSessionAlive)
}

// turnSessionAlive reports whether a TURN credential's session is still
// signed in: not signed out, the token version unchanged, the account active.
func (c *components) turnSessionAlive(user uuid.UUID, sess turnrelay.Session) (bool, error) {
	ctx, cancel := context.WithTimeout(c.ctx, 2*time.Second)
	defer cancel()
	return c.sessions.SessionAlive(ctx, user, sess.ID, sess.TokenVersion)
}
