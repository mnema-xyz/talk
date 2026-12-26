package server

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/turnrelay"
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
// A guest has no session of a member's: their credential lives as long as the
// visit it was handed out for.
func (c *components) turnSessionAlive(user uuid.UUID, sess turnrelay.Session) (bool, error) {
	ctx, cancel := context.WithTimeout(c.ctx, 2*time.Second)
	defer cancel()
	alive, err := c.sessions.SessionAlive(ctx, user, sess.ID, sess.TokenVersion)
	if err != nil || alive || !perm.WasGuest(user) {
		return alive, err
	}
	return c.guests.RelayAlive(ctx, user, sess.TokenVersion)
}

// relayLive is the hub as the account handlers see it, which also tells the
// built-in TURN relay about sign-outs: the relay's auth handler may not ask
// the database (it runs before a request's integrity is proven), so without
// this a signed-out credential would only be refused after the integrity
// check, with 486 instead of 401.
type relayLive struct {
	auth.LiveControl
	relay        *turnrelay.Server
	tokenVersion func(uuid.UUID) (int, bool)
}

// liveControl wraps the hub when the built-in relay runs.
func (c *components) liveControl(hub auth.LiveControl) auth.LiveControl {
	if c.d.TURN == nil {
		return hub
	}
	return relayLive{LiveControl: hub, relay: c.d.TURN, tokenVersion: c.currentTokenVersion}
}

// DisconnectSession ends one session's relay credentials and its sockets.
func (l relayLive) DisconnectSession(jti string) {
	l.relay.EndSession(jti)
	l.LiveControl.DisconnectSession(jti)
}

// DisconnectUser follows a password change, a sign-out everywhere, a ban or
// a removal: credentials of an older token version stop working.
func (l relayLive) DisconnectUser(id uuid.UUID) {
	if tv, ok := l.tokenVersion(id); ok {
		l.relay.RetireTokenVersions(id, tv)
	}
	l.LiveControl.DisconnectUser(id)
}

// currentTokenVersion reads a member's token version; false when it cannot.
func (c *components) currentTokenVersion(id uuid.UUID) (int, bool) {
	ctx, cancel := context.WithTimeout(c.ctx, 2*time.Second)
	defer cancel()
	var tv int
	if err := c.d.DB.QueryRow(ctx, `SELECT token_version FROM users WHERE id = $1`, id).Scan(&tv); err != nil {
		return 0, false
	}
	return tv, true
}

// mayJoinVoice is what the built-in TURN relay asks before it hands out or
// honours credentials: the account is neither disabled nor banned and the
// member could join a Talk right now. An error means the answer is unknown
// (a database or permission lookup failed), which the relay must not treat as
// a withdrawal.
func (c *components) mayJoinVoice(user uuid.UUID) (bool, error) {
	ctx, cancel := context.WithTimeout(c.ctx, 2*time.Second)
	defer cancel()
	if c.d.DB != nil {
		var active bool
		if err := c.d.DB.QueryRow(ctx, `SELECT NOT `+auth.InactiveSQL("")+` FROM users WHERE id = $1`, user).Scan(&active); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return false, nil
			}
			return false, err
		}
		if !active {
			return false, nil
		}
	}
	snap, err := c.permSvc.Snapshot(ctx)
	if err != nil {
		return false, err
	}
	return snap.MayConnectAnywhere(perm.Subject{ID: user}) && !snap.RulesPending(user), nil
}
