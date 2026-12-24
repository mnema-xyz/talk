package main

import (
	"bytes"
	"log/slog"
	"net"
	"net/netip"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v3/internal/config"
	"github.com/mnema-xyz/talk/v3/internal/setupcheck"
	"github.com/mnema-xyz/talk/v3/internal/sfu"
)

func TestProvesOutsideReach(t *testing.T) {
	pub := netip.MustParseAddr("203.0.113.7")
	other := netip.MustParseAddr("198.51.100.9")
	announced := []net.IP{net.ParseIP("203.0.113.7"), net.ParseIP("192.168.1.5")}
	cases := []struct {
		name string
		ev   sfu.ICEConnected
		want bool
	}{
		{"srflx from outside", sfu.ICEConnected{Remote: other, RemoteType: "srflx"}, true},
		{"host from outside", sfu.ICEConnected{Remote: other, RemoteType: "host"}, true},
		{"relayed, even at a public address", sfu.ICEConnected{Remote: other, RemoteType: "relay"}, false},
		{"relay seen from the server at its own public address", sfu.ICEConnected{Remote: pub, RemoteType: "prflx"}, false},
		{"own announced address as srflx", sfu.ICEConnected{Remote: pub, RemoteType: "srflx"}, false},
	}
	for _, c := range cases {
		if got := provesOutsideReach(c.ev, announced); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}

// The log says once that nobody reaches the voice port directly, as soon as
// two members in Talks needed the relay and nobody did without it.
func TestLogSaysWhenNobodyGetsDirectMedia(t *testing.T) {
	ann, relays, member := []net.IP{net.ParseIP("203.0.113.7")}, []net.IP{net.IPv4(172, 19, 0, 5).To4()}, uuid.New
	relayed := func(who uuid.UUID) sfu.ICEConnected {
		return sfu.ICEConnected{Remote: netip.MustParseAddr("172.19.0.5"), RemoteType: "relay", Member: who}
	}
	unnamed := func(who uuid.UUID) sfu.ICEConnected {
		return sfu.ICEConnected{Remote: netip.MustParseAddr("172.19.0.5"), RemoteType: "prflx", Member: who}
	}
	direct := func(who uuid.UUID) sfu.ICEConnected {
		return sfu.ICEConnected{Remote: netip.MustParseAddr("198.51.100.9"), RemoteType: "prflx", Member: who}
	}
	looped := func(who uuid.UUID) sfu.ICEConnected {
		return sfu.ICEConnected{Remote: netip.MustParseAddr("203.0.113.7"), RemoteType: "prflx", Member: who}
	}
	anna := member()
	cases := map[string]struct {
		events []sfu.ICEConnected
		lines  int
	}{
		"two members over the relay":             {[]sfu.ICEConnected{relayed(anna), unnamed(member())}, 1},
		"said once":                              {[]sfu.ICEConnected{relayed(anna), relayed(member()), relayed(member()), relayed(anna)}, 1},
		"one member who joins again":             {[]sfu.ICEConnected{relayed(anna), relayed(anna), unnamed(anna)}, 0},
		"somebody was direct before":             {[]sfu.ICEConnected{direct(member()), relayed(anna), relayed(member())}, 0},
		"somebody was direct in between":         {[]sfu.ICEConnected{relayed(anna), direct(member()), relayed(member())}, 0},
		"connection tests take the relay anyway": {[]sfu.ICEConnected{relayed(uuid.Nil), relayed(uuid.Nil), relayed(anna)}, 0},
		"home router showing its public address": {[]sfu.ICEConnected{looped(anna), looped(member())}, 0},
		"a direct connection test counts":        {[]sfu.ICEConnected{relayed(anna), direct(uuid.Nil), relayed(member())}, 0},
		"unreadable remote ends say nothing":     {[]sfu.ICEConnected{relayed(anna), {Member: member()}}, 0},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			var log bytes.Buffer
			prev := slog.Default()
			slog.SetDefault(slog.New(slog.NewTextHandler(&log, nil)))
			t.Cleanup(func() { slog.SetDefault(prev) })
			cfg := &config.Config{WebRTCUDPPortMin: 50000, WebRTCUDPPortMax: 50050, WebRTCUDPMuxPort: 50000}
			setup := &setupcheck.Runtime{}
			for _, ev := range c.events {
				noteMediaPath(cfg, setup, ev, sfu.Endpoints{Announced: ann, Local: relays})
			}
			if got := strings.Count(log.String(), "No member reaches the voice port directly"); got != c.lines {
				t.Fatalf("%d lines, want %d:\n%s", got, c.lines, log.String())
			}
			if c.lines == 1 && (!strings.Contains(log.String(), "level=WARN") || !strings.Contains(log.String(), "Forward UDP 50000-50050")) {
				t.Fatalf("not a warning with the fix: %s", log.String())
			}
		})
	}
}
