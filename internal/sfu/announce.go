package sfu

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/mnema-xyz/talk/v3/internal/safego"
	"github.com/pion/ice/v4"
	"github.com/pion/transport/v5"
	"github.com/pion/webrtc/v4"
)

// ResolveAnnounce turns WEBRTC_NAT_1TO1_IP entries into IPv4 addresses. An
// entry is an IP or a host name (e.g. a dynamic-DNS name for a home
// connection whose public IP changes). Duplicates are dropped, order is kept.
func ResolveAnnounce(ctx context.Context, entries []string) ([]string, error) {
	var out []string
	add := func(a netip.Addr) {
		a = a.Unmap()
		if a.Is4() && !slices.Contains(out, a.String()) {
			out = append(out, a.String())
		}
	}
	for _, e := range entries {
		if a, err := netip.ParseAddr(e); err == nil {
			if !a.Unmap().Is4() {
				return nil, fmt.Errorf("WEBRTC_NAT_1TO1_IP: %s is not an IPv4 address", e)
			}
			add(a)
			continue
		}
		addrs, err := net.DefaultResolver.LookupNetIP(ctx, "ip4", e)
		if err != nil {
			return nil, fmt.Errorf("WEBRTC_NAT_1TO1_IP: resolve %s: %w", e, err)
		}
		for _, a := range addrs {
			add(a)
		}
	}
	return out, nil
}

// announceRewriteRules turns the announced addresses into ICE address rewrite
// rules that publish them as host candidates in place of the container's own
// addresses. It mirrors what Pion derives from the deprecated
// SettingEngine.SetNAT1To1IPs(ips, ICECandidateTypeHost): all addresses
// together form one catch-all rule. Replace is the mode Pion defaults to for
// host candidates. The addresses come from ResolveAnnounce, which accepts
// plain IPs and host names only, so there is no "external/local" form.
func announceRewriteRules(ips []string) []webrtc.ICEAddressRewriteRule {
	rules := make([]webrtc.ICEAddressRewriteRule, 0, 1)
	if len(ips) > 0 {
		rules = append(rules, webrtc.ICEAddressRewriteRule{
			External:        slices.Clone(ips),
			AsCandidateType: webrtc.ICECandidateTypeHost,
			Mode:            webrtc.ICEAddressRewriteReplace,
		})
	}
	return rules
}

// KeepAnnounceCurrent re-resolves host-name entries every interval and
// switches the SFU to the new addresses when they changed. Entries that are
// all IPs never change, so nothing runs for them.
func (s *SFU) KeepAnnounceCurrent(ctx context.Context, entries []string, every time.Duration) {
	if !hasHostName(entries) {
		return
	}
	s.announcers.Add(1)
	safego.Go("sfu_announce", safego.Crash, func() {
		defer s.announcers.Done()
		t := time.NewTicker(every)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
			s.refreshAnnounce(ctx, entries)
		}
	})
}

// hasHostName reports whether any entry is a host name rather than an IP.
func hasHostName(entries []string) bool {
	for _, e := range entries {
		if _, err := netip.ParseAddr(e); err != nil {
			return true
		}
	}
	return false
}

// refreshAnnounce resolves entries once and switches the SFU to the result
// when it differs from the current addresses. A failure keeps the current ones.
func (s *SFU) refreshAnnounce(ctx context.Context, entries []string) {
	rctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	ips, err := ResolveAnnounce(rctx, entries)
	cancel()
	if err != nil {
		slog.Warn("webrtc announce: resolve failed, keeping current addresses", "err", err)
		return
	}
	if slices.Equal(ips, s.AnnouncedIPs()) {
		return
	}
	if err := s.SetAnnouncedIPs(ips); err != nil {
		slog.Warn("webrtc announce: update failed", "err", err)
		return
	}
	slog.Info("webrtc announce: addresses changed", "ips", ips)
}

// KeepAnnounceDetected repeats an address detection (a STUN probe for the
// public IP) every interval and switches the SFU to the result when it
// changed, which follows a home connection whose address is reassigned. A
// failed detection keeps the current address. extra (the host's LAN
// addresses) is announced after the detected one.
func (s *SFU) KeepAnnounceDetected(ctx context.Context, every time.Duration, extra []string, detect func(context.Context) (string, error)) {
	safego.Go("sfu_announce", safego.Crash, func() {
		t := time.NewTicker(every)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
			ip, err := detect(ctx)
			if err != nil {
				slog.Warn("webrtc announce: public address detection failed, keeping current addresses", "err", err)
				continue
			}
			if ips := append([]string{ip}, extra...); !slices.Equal(ips, s.AnnouncedIPs()) {
				if err := s.SetAnnouncedIPs(ips); err != nil {
					slog.Warn("webrtc announce: update failed", "err", err)
					continue
				}
				slog.Info("webrtc announce: detected public address changed", "ips", ips)
			}
		}
	})
}

// reachableMux is a UDP mux that names the socket members reach first.
//
// The mux has one socket per address. With announced addresses every IPv4
// socket would be offered under the same address and port, so Pion registers a
// member with the first one only, and packets that arrive at another socket
// find nobody. Which one is first is the kernel's order of the interfaces, and
// Docker creates those of a container with two networks in either order: when
// an internal network came first, no member got a direct media connection
// until the next restart.
type reachableMux struct {
	ice.UDPMux
	addrs []net.Addr
}

func (m reachableMux) GetListenAddresses() []net.Addr { return slices.Clone(m.addrs) }

// newReachableMux puts the address members reach in front (reachableFirst).
func newReachableMux(mux ice.UDPMux, network transport.Net, announceIPs []string) ice.UDPMux {
	was := mux.GetListenAddresses()
	addrs := reachableFirst(was, ipv4s(announceIPs), addressesOf(network, defaultRouteInterfaces()))
	if at := firstIPv4(addrs); at >= 0 && addrs[at] != was[at] {
		slog.Info("webrtc: members reach the socket with the default route, not the first one", "socket", addrs[at].String(), "first", was[at].String())
	}
	return reachableMux{UDPMux: mux, addrs: addrs}
}

// reachableFirst returns addrs with the first IPv4 address replaced in its
// place when members cannot reach it. A machine's own announced address is
// reached directly, and everything forwarded to the machine (a router, Docker's
// published ports) arrives where the default route is. The order changes only
// when the first IPv4 address is neither and another one is: several real
// interfaces, a host without a default route and platforms on which the routes
// are not known keep the kernel's order.
func reachableFirst(addrs []net.Addr, announced, routed []net.IP) []net.Addr {
	first := firstIPv4(addrs)
	if first < 0 {
		return addrs
	}
	in := func(list []net.IP) func(net.Addr) bool {
		return func(a net.Addr) bool { ip := ipv4Of(a); return ip != nil && containsIP(list, ip) }
	}
	if in(announced)(addrs[first]) || in(routed)(addrs[first]) {
		return addrs
	}
	at := slices.IndexFunc(addrs, in(announced))
	if at < 0 {
		at = slices.IndexFunc(addrs, in(routed))
	}
	if at < 0 {
		return addrs
	}
	out := slices.Delete(slices.Clone(addrs), at, at+1)
	return slices.Insert(out, first, addrs[at])
}

func firstIPv4(addrs []net.Addr) int {
	return slices.IndexFunc(addrs, func(a net.Addr) bool { return ipv4Of(a) != nil })
}

func ipv4Of(a net.Addr) net.IP {
	if u, ok := a.(*net.UDPAddr); ok {
		return u.IP.To4()
	}
	return nil
}

// addressesOf lists the IPv4 addresses of the named interfaces.
func addressesOf(network transport.Net, names []string) []net.IP {
	var out []net.IP
	for _, name := range names {
		iface, err := network.InterfaceByName(name)
		if err != nil {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			if n, ok := a.(*net.IPNet); ok && n.IP.To4() != nil {
				out = append(out, n.IP.To4())
			}
		}
	}
	return out
}

// defaultRouteInterfaces names the interfaces with an IPv4 default route in the
// main routing table; none where that table cannot be read (every platform but
// Linux). Tests replace it.
var defaultRouteInterfaces = func() []string {
	f, err := os.Open("/proc/net/route")
	if err != nil {
		return nil
	}
	defer f.Close()
	return parseDefaultRoutes(f)
}

// Flags of a route (linux/route.h).
const (
	routeUp     = 0x1
	routeReject = 0x200
)

// parseDefaultRoutes reads the format of /proc/net/route: a header, then one
// route per line with the interface, destination, gateway, flags and, as the
// eighth field, the mask, all numbers in hexadecimal.
func parseDefaultRoutes(r io.Reader) []string {
	var out []string
	lines := bufio.NewScanner(r)
	for lines.Scan() {
		f := strings.Fields(lines.Text())
		if len(f) < 8 || f[1] != "00000000" || f[7] != "00000000" {
			continue
		}
		flags, err := strconv.ParseUint(f[3], 16, 16)
		if err != nil || flags&routeUp == 0 || flags&routeReject != 0 || slices.Contains(out, f[0]) {
			continue
		}
		out = append(out, f[0])
	}
	return out
}
