package sfu

import (
	"context"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/pion/ice/v4"
	"github.com/pion/transport/v5"
	"github.com/pion/webrtc/v4"
)

// The addresses of a container on Docker's published network and on two
// that nothing is forwarded to.
const (
	publishedAddr = "172.19.0.5"
	internalAddr  = "172.20.0.3"
	otherAddr     = "172.21.0.4"
)

// dockerNet is the network of a container with two interfaces: packets for the
// published port reach the socket on publishedAddr, and nothing comes in or
// goes out through the others. The sockets are real loopback ones.
type dockerNet struct {
	transport.Net
	ifaces []*transport.Interface
	astray atomic.Int32
}

func newDockerNet(t *testing.T, order ...string) *dockerNet {
	t.Helper()
	base, err := newFastNet()
	if err != nil {
		t.Fatal(err)
	}
	n := &dockerNet{Net: base}
	for i, addr := range order {
		iface := transport.NewInterface(net.Interface{Index: i + 2, Name: "eth" + strconv.Itoa(i), Flags: net.FlagUp})
		iface.AddAddress(&net.IPNet{IP: net.ParseIP(addr), Mask: net.CIDRMask(16, 32)})
		n.ifaces = append(n.ifaces, iface)
	}
	return n
}

func (n *dockerNet) Interfaces() ([]*transport.Interface, error) { return n.ifaces, nil }

func (n *dockerNet) ListenUDP(network string, laddr *net.UDPAddr) (transport.UDPConn, error) {
	published := laddr.IP.String() == publishedAddr
	bind := &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)}
	if published {
		bind.Port = laddr.Port
	}
	conn, err := net.ListenUDP("udp4", bind)
	if err != nil {
		return nil, err
	}
	return containerSocket{UDPConn: conn, addr: laddr, published: published, astray: &n.astray}, nil
}

// containerSocket counts what is sent from an address nobody can answer to
// (astray) and sends the rest.
type containerSocket struct {
	*net.UDPConn
	addr      *net.UDPAddr
	published bool
	astray    *atomic.Int32
}

func (s containerSocket) LocalAddr() net.Addr { return s.addr }

func (s containerSocket) ReadFromAddrPort(b []byte) (int, netip.AddrPort, error) {
	return s.UDPConn.ReadFromUDPAddrPort(b)
}

func (s containerSocket) WriteToAddrPort(b []byte, to netip.AddrPort) (int, error) {
	if !s.published {
		s.astray.Add(1)
		return len(b), nil
	}
	return s.UDPConn.WriteToUDPAddrPort(b, to)
}

// announcedOnDocker is an SFU on the network n, announced as a server is whose
// host has the address 127.0.0.1 and publishes the media port on it.
func announcedOnDocker(t *testing.T, n transport.Net, announce ...string) *SFU {
	t.Helper()
	prev := muxNet
	muxNet = func() (transport.Net, error) { return n, nil }
	t.Cleanup(func() { muxNet = prev })
	port := unusedLoopbackUDPPort(t)
	s, err := NewSFU(port, port, append([]string{"127.0.0.1", "203.0.113.7"}, announce...), nil, WithUDPMuxPort(port))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

// Nothing says beforehand on which of its networks a server is reached: Docker
// creates the interfaces in either order, and Docker Swarm's members come in on
// one without a default route. A member must connect directly on each of them.
func TestMemberConnectsDirectlyWhicheverNetworkComesFirst(t *testing.T) {
	for name, order := range map[string][]string{
		"the published one is the only one": {publishedAddr},
		"the published one is first":        {publishedAddr, internalAddr},
		"an internal one is first":          {internalAddr, publishedAddr},
		"the published one is in between":   {internalAddr, publishedAddr, otherAddr},
		"the published one is last":         {otherAddr, internalAddr, publishedAddr},
	} {
		t.Run(name, func(t *testing.T) {
			n := newDockerNet(t, order...)
			s := announcedOnDocker(t, n)
			runConcurrentPeerDataExchange(t, s, createLoopbackClientAPI(), 1)
			if astray := n.astray.Load(); order[0] == publishedAddr && astray != 0 {
				t.Errorf("%d packets left from an address nobody can answer to", astray)
			}
		})
	}
}

// The addresses of the server's own networks are no use to a browser and are
// not told: not in an offer, not as a candidate, not in the answer to a
// connection test. One that is announced itself is.
func TestBrowsersAreToldAnnouncedAddressesOnly(t *testing.T) {
	s := announcedOnDocker(t, newDockerNet(t, internalAddr, publishedAddr, otherAddr), otherAddr)
	want := []string{"127.0.0.1", "203.0.113.7", otherAddr}

	candidates, offers := make(chan string, 16), make(chan string, 4)
	_, peer, err := s.Join(uuid.New(), uuid.New(), "",
		func(d webrtc.SessionDescription) { offers <- d.SDP },
		func(c *webrtc.ICECandidateInit) { candidates <- c.Candidate })
	if err != nil {
		t.Fatal(err)
	}
	var told []string
	for len(told) < len(want) {
		select {
		case c := <-candidates:
			told = append(told, strings.Fields(c)[4])
		case <-time.After(5 * time.Second):
			t.Fatalf("told candidates %v, want %v", told, want)
		}
	}
	waitSFUCondition(t, "all candidates gathered", func() bool { return peer.PC.ICEGatheringState() == webrtc.ICEGatheringStateComplete })
	// Every later offer names what was gathered.
	<-offers
	peer.resendOffer(peer.offerGen.Load(), 1)
	_, probe := dataChannelOffer(t, newLoopbackSFU(t))
	answer, err := s.Probe(context.Background(), "m", probe)
	if err != nil {
		t.Fatal(err)
	}
	for what, addrs := range map[string][]string{"candidates": told, "a later offer": candidateAddresses(<-offers), "a connection test": candidateAddresses(answer)} {
		slices.Sort(addrs)
		if got := slices.Compact(addrs); !slices.Equal(got, slices.Sorted(slices.Values(want))) {
			t.Errorf("%s name %v, want %v", what, got, want)
		}
	}
	if len(candidates) != 0 {
		t.Errorf("one more candidate was told: %s", <-candidates)
	}
}

func candidateAddresses(sdp string) []string {
	var out []string
	for line := range strings.Lines(sdp) {
		if strings.HasPrefix(line, "a=candidate:") {
			out = append(out, strings.Fields(line)[4])
		}
	}
	return out
}

// With nothing announced the addresses are offered as they are, each by its
// own socket, and all of them are told.
func TestUnannouncedAddressesAreOfferedAsTheyAre(t *testing.T) {
	mux := &addressesOnly{addrs: udpAddrs(internalAddr, publishedAddr)}
	if _, changed := newEverySocketMux(mux, nil).(everySocketMux); changed {
		t.Error("the sockets of a server without announced addresses are treated as hidden ones")
	}
	if hidden := hiddenAddresses(mux, nil); hidden != nil {
		t.Errorf("hidden: %v", hidden)
	}
}

func TestSocketOfEachAnnouncedAddress(t *testing.T) {
	const eth0, eth1, wg0, public = "192.168.1.20", "192.168.7.20", "10.8.0.2", "203.0.113.7"
	cases := map[string]struct {
		sockets, announced []string
		first, hidden      []string // offered by the first socket; not told
	}{
		"one socket":                          {[]string{eth0}, []string{public}, []string{public}, []string{eth0}},
		"one socket, announced as well":       {[]string{eth0}, []string{public, eth0}, []string{public, eth0}, nil},
		"several sockets":                     {[]string{wg0, eth0}, []string{public}, []string{public}, []string{wg0, eth0}},
		"the first one is announced as well":  {[]string{eth0, wg0}, []string{public, eth0}, []string{public, eth0}, []string{wg0}},
		"another one is announced as well":    {[]string{wg0, eth0}, []string{public, eth0}, []string{public}, []string{wg0}},
		"two are announced and nothing else":  {[]string{eth0, eth1}, []string{eth0, eth1}, []string{eth0}, nil},
		"only another one is announced":       {[]string{wg0, eth0}, []string{eth0}, nil, []string{wg0}},
		"IPv6 sockets keep their own address": {[]string{"2001:db8::5", eth0}, []string{public}, []string{public}, []string{eth0}},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			mux := &addressesOnly{addrs: udpAddrs(c.sockets...)}
			var first []string
			for _, rule := range announceRewriteRules(c.announced, ipv4Sockets(mux)) {
				first = append(first, rule.External...)
			}
			if !slices.Equal(first, c.first) {
				t.Errorf("the first socket offers %v, want %v", first, c.first)
			}
			if hidden := hiddenAddresses(mux, c.announced); !slices.Equal(hidden, c.hidden) {
				t.Errorf("hidden: %v, want %v", hidden, c.hidden)
			}
		})
	}
}

// addressesOnly is a mux that only has addresses.
type addressesOnly struct {
	ice.UDPMux
	addrs []net.Addr
}

func (m *addressesOnly) GetListenAddresses() []net.Addr { return m.addrs }

func udpAddrs(ips ...string) []net.Addr {
	var out []net.Addr
	for _, ip := range ips {
		out = append(out, &net.UDPAddr{IP: net.ParseIP(ip), Port: 50000})
	}
	return out
}
