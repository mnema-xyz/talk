package sfu

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/mnema-xyz/talk/v3/internal/safego"
	"github.com/pion/ice/v4"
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
//
// With several sockets behind one mux the rule is for the first one alone (see
// everySocketMux), and an announced address that is another socket's own is
// left to that socket.
func announceRewriteRules(ips []string, sockets []*net.UDPAddr) []webrtc.ICEAddressRewriteRule {
	rule := webrtc.ICEAddressRewriteRule{
		External:        slices.Clone(ips),
		AsCandidateType: webrtc.ICECandidateTypeHost,
		Mode:            webrtc.ICEAddressRewriteReplace,
	}
	if len(sockets) > 1 {
		rule.Local = sockets[0].IP.String()
		rule.External = slices.DeleteFunc(rule.External, func(ip string) bool {
			return slices.ContainsFunc(sockets[1:], func(a *net.UDPAddr) bool { return a.IP.String() == ip })
		})
	}
	if len(rule.External) == 0 {
		return []webrtc.ICEAddressRewriteRule{}
	}
	return []webrtc.ICEAddressRewriteRule{rule}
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

// everySocketMux serves a member on every IPv4 socket of the mux.
//
// The mux has one socket per address. All IPv4 sockets are offered under the
// announced addresses and the same port, so Pion registers a member with the
// first socket only, and packets that arrive at another one find nobody. Which
// one members reach cannot be told beforehand: Docker creates the interfaces of
// a container with two networks in either order, and neither the order nor the
// routes say where packets come in (a VPN with the default route, the ingress
// network of Docker Swarm).
//
// So only the first socket stands for the announced addresses, and each other
// one becomes a candidate of its own, under its own address, that the browser
// is not told of (hiddenAddresses). A browser's check that arrives there is
// answered there, and ICE goes on with the socket that works.
type everySocketMux struct {
	ice.UDPMux
	// extra are the IPv4 sockets after the first.
	extra map[string]bool
}

func newEverySocketMux(mux ice.UDPMux, announceIPs []string) ice.UDPMux {
	sockets := ipv4Sockets(mux)
	if len(announceIPs) == 0 || len(sockets) < 2 {
		return mux
	}
	extra := make(map[string]bool, len(sockets)-1)
	for _, a := range sockets[1:] {
		extra[a.String()] = true
	}
	slog.Info("webrtc: members are served on every socket", "sockets", fmt.Sprint(sockets))
	return everySocketMux{UDPMux: mux, extra: extra}
}

func (m everySocketMux) GetConn(ufrag string, addr net.Addr) (net.PacketConn, error) {
	conn, err := m.UDPMux.GetConn(ufrag, addr)
	if err != nil || !m.extra[addr.String()] {
		return conn, err
	}
	if fast, ok := conn.(ice.AddrPortReaderWriter); ok {
		return &quietConn{PacketConn: conn, io: fast}, nil
	}
	return conn, nil
}

// quietConn sends nothing until something arrived on it. The server checks
// every address a browser names from every socket; from one that members do not
// reach, those packets would leave the machine with an address nobody can
// answer to.
type quietConn struct {
	net.PacketConn
	io    ice.AddrPortReaderWriter
	heard atomic.Bool
}

func (c *quietConn) ReadFromAddrPort(b []byte) (int, netip.AddrPort, error) {
	n, from, err := c.io.ReadFromAddrPort(b)
	c.note(err)
	return n, from, err
}

func (c *quietConn) ReadFrom(b []byte) (int, net.Addr, error) {
	n, from, err := c.PacketConn.ReadFrom(b)
	c.note(err)
	return n, from, err
}

func (c *quietConn) note(err error) {
	if err == nil && !c.heard.Load() {
		c.heard.Store(true)
	}
}

func (c *quietConn) WriteToAddrPort(b []byte, to netip.AddrPort) (int, error) {
	if !c.heard.Load() {
		return len(b), nil
	}
	return c.io.WriteToAddrPort(b, to)
}

func (c *quietConn) WriteTo(b []byte, to net.Addr) (int, error) {
	if !c.heard.Load() {
		return len(b), nil
	}
	return c.PacketConn.WriteTo(b, to)
}

// ipv4Sockets lists the addresses of the mux's IPv4 sockets, in its order.
func ipv4Sockets(mux ice.UDPMux) []*net.UDPAddr {
	if mux == nil {
		return nil
	}
	var out []*net.UDPAddr
	for _, a := range mux.GetListenAddresses() {
		if u, ok := a.(*net.UDPAddr); ok && u.IP.To4() != nil {
			out = append(out, u)
		}
	}
	return out
}

// hiddenAddresses are those of the server's own socket addresses that browsers
// must not be told: the ones that are not announced.
func hiddenAddresses(mux ice.UDPMux, announceIPs []string) []string {
	if len(announceIPs) == 0 {
		return nil
	}
	var out []string
	for _, a := range ipv4Sockets(mux) {
		if ip := a.IP.String(); !slices.Contains(announceIPs, ip) {
			out = append(out, ip)
		}
	}
	return out
}

// tellAnnounced wraps what hands offers and candidates to a browser so that
// they carry no hidden address.
func tellAnnounced(hidden []string, offer func(webrtc.SessionDescription), candidate func(*webrtc.ICECandidateInit)) (func(webrtc.SessionDescription), func(*webrtc.ICECandidateInit)) {
	if len(hidden) == 0 {
		return offer, candidate
	}
	tellOffer, tellCandidate := offer, candidate
	if offer != nil {
		tellOffer = func(d webrtc.SessionDescription) {
			d.SDP = withoutHidden(d.SDP, hidden)
			offer(d)
		}
	}
	if candidate != nil {
		tellCandidate = func(c *webrtc.ICECandidateInit) {
			if !namesHidden(c.Candidate, hidden) {
				candidate(c)
			}
		}
	}
	return tellOffer, tellCandidate
}

// withoutHidden removes the candidate lines of hidden addresses from an SDP.
func withoutHidden(sdp string, hidden []string) string {
	if len(hidden) == 0 {
		return sdp
	}
	var out strings.Builder
	for line := range strings.Lines(sdp) {
		if c, ok := strings.CutPrefix(line, "a="); ok && namesHidden(c, hidden) {
			continue
		}
		out.WriteString(line)
	}
	return out.String()
}

// namesHidden reports whether a candidate ("candidate:" and its fields, the
// address being the fifth) is one of a hidden address.
func namesHidden(candidate string, hidden []string) bool {
	if !strings.HasPrefix(candidate, "candidate:") {
		return false
	}
	f := strings.Fields(candidate)
	return len(f) > 4 && slices.Contains(hidden, f[4])
}
