package main

import (
	"log/slog"
	"net"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/config"
	"github.com/mnema-xyz/talk/v4/internal/setupcheck"
	"github.com/mnema-xyz/talk/v4/internal/sfu"
)

// noteMediaPath tells the setup checks how a media connection reached the
// server, and logs the voice port check when it now says that nobody comes
// without the relay. A connection test counts only when it was direct: it
// takes the relay on purpose.
func noteMediaPath(cfg *config.Config, setup *setupcheck.Runtime, ev sfu.ICEConnected, ep sfu.Endpoints) {
	if !ev.Remote.IsValid() {
		return
	}
	relayed := cameThroughRelay(ev, ep)
	if (!relayed || ev.Member != uuid.Nil) && setup.RecordMediaPath(ev.Member, relayed) {
		setupcheck.LogVoiceReach(slog.Default(), cfg, setup)
	}
	if provesOutsideReach(ev, ep.Announced) {
		setup.RecordICEConnected(ev.Remote, time.Now())
	}
}

// cameThroughRelay says whether the other end is a TURN relay. The built-in
// one shows either as the relay candidate the browser named or, when its first
// packet was faster, as a peer-reflexive one at the address of the server's own
// socket. The announced address says nothing: a home router shows it for
// members of its own network who come in directly.
func cameThroughRelay(ev sfu.ICEConnected, ep sfu.Endpoints) bool {
	if ev.RemoteType == "relay" {
		return true
	}
	own := func(ip net.IP) bool { return ip.Equal(ev.Remote.AsSlice()) }
	return ev.RemoteType == "prflx" && slices.ContainsFunc(ep.Local, own)
}

// provesOutsideReach says whether a finished ICE connection shows that the
// voice port is reachable from outside. A relayed connection does not: the
// built-in TURN relay's own address is the server's public one. Neither does a
// peer-reflexive remote at one of the server's own announced addresses, which
// is the relay seen from the server.
func provesOutsideReach(ev sfu.ICEConnected, announced []net.IP) bool {
	if ev.RemoteType == "relay" {
		return false
	}
	for _, a := range announced {
		if a.Equal(ev.Remote.AsSlice()) {
			return false
		}
	}
	return true
}
