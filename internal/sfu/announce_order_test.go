package sfu

import (
	"net"
	"net/netip"
	"slices"
	"strings"
	"testing"

	"github.com/pion/transport/v5"
)

// The addresses of a container on Docker's published network and on an
// internal one, which has no way out and which nothing is forwarded to.
const (
	publishedAddr = "172.19.0.5"
	internalAddr  = "172.20.0.3"
)

// dockerNet is the network of a container with two interfaces: packets for the
// published port reach the socket on publishedAddr, and nothing comes in or
// goes out through the internal one. The sockets are real loopback ones.
type dockerNet struct {
	transport.Net
	ifaces []*transport.Interface
}

func newDockerNet(t *testing.T, order ...string) *dockerNet {
	t.Helper()
	base, err := newFastNet()
	if err != nil {
		t.Fatal(err)
	}
	n := &dockerNet{Net: base}
	for i, addr := range order {
		iface := transport.NewInterface(net.Interface{Index: i + 2, Name: ifaceOf[addr], Flags: net.FlagUp})
		iface.AddAddress(&net.IPNet{IP: net.ParseIP(addr), Mask: net.CIDRMask(16, 32)})
		n.ifaces = append(n.ifaces, iface)
	}
	return n
}

var ifaceOf = map[string]string{publishedAddr: "main0", internalAddr: "inner0"}

func (n *dockerNet) Interfaces() ([]*transport.Interface, error) { return n.ifaces, nil }

func (n *dockerNet) InterfaceByName(name string) (*transport.Interface, error) {
	for _, i := range n.ifaces {
		if i.Name == name {
			return i, nil
		}
	}
	return nil, transport.ErrInterfaceNotFound
}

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
	return containerSocket{UDPConn: conn, addr: laddr, published: published}, nil
}

type containerSocket struct {
	*net.UDPConn
	addr      *net.UDPAddr
	published bool
}

func (s containerSocket) LocalAddr() net.Addr { return s.addr }

func (s containerSocket) WriteTo(b []byte, to net.Addr) (int, error) {
	if !s.published {
		return len(b), nil
	}
	return s.UDPConn.WriteTo(b, to)
}

func (s containerSocket) WriteToUDPAddrPort(b []byte, to netip.AddrPort) (int, error) {
	if !s.published {
		return len(b), nil
	}
	return s.UDPConn.WriteToUDPAddrPort(b, to)
}

func useNetwork(t *testing.T, n transport.Net, routed ...string) {
	t.Helper()
	prevNet, prevRoutes := muxNet, defaultRouteInterfaces
	muxNet = func() (transport.Net, error) { return n, nil }
	defaultRouteInterfaces = func() []string { return routed }
	t.Cleanup(func() { muxNet, defaultRouteInterfaces = prevNet, prevRoutes })
}

// Docker creates the interfaces of a container with two networks in either
// order. A member must get a direct media connection in both.
func TestMemberConnectsDirectlyWhicheverNetworkComesFirst(t *testing.T) {
	for name, order := range map[string][]string{
		"published network first": {publishedAddr, internalAddr},
		"internal network first":  {internalAddr, publishedAddr},
	} {
		t.Run(name, func(t *testing.T) {
			useNetwork(t, newDockerNet(t, order...), ifaceOf[publishedAddr])
			port := unusedLoopbackUDPPort(t)
			// 127.0.0.1 stands for the host's address the port is published on.
			s, err := NewSFU(port, port, []string{"127.0.0.1", "203.0.113.7"}, nil, WithUDPMuxPort(port))
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = s.Close() })
			if local := s.Endpoints().Local; len(local) != 2 || local[0].String() != publishedAddr {
				t.Errorf("the relay would forward to %v first, want %s", local, publishedAddr)
			}
			runConcurrentPeerDataExchange(t, s, createLoopbackClientAPI(), 1)
		})
	}
}

func TestReachableAddressComesFirst(t *testing.T) {
	const eth0, eth1, wg0, v6 = "192.168.1.20", "203.0.113.7", "10.8.0.2", "2001:db8::5"
	cases := map[string]struct {
		addrs, announced, routed, want []string
	}{
		"one interface":                               {[]string{eth0}, []string{eth1}, []string{eth0}, []string{eth0}},
		"the default route is first already":          {[]string{eth0, wg0}, []string{"198.51.100.1"}, []string{eth0}, []string{eth0, wg0}},
		"the first has no way out":                    {[]string{wg0, eth0}, []string{"198.51.100.1"}, []string{eth0}, []string{eth0, wg0}},
		"nothing announced":                           {[]string{wg0, eth0}, nil, []string{eth0}, []string{eth0, wg0}},
		"two ways out keep their order":               {[]string{wg0, eth0}, []string{"198.51.100.1"}, []string{eth0, wg0}, []string{wg0, eth0}},
		"no default route":                            {[]string{wg0, eth0}, []string{"198.51.100.1"}, nil, []string{wg0, eth0}},
		"the route's interface has no socket":         {[]string{wg0, eth0}, []string{"198.51.100.1"}, []string{"10.9.9.9"}, []string{wg0, eth0}},
		"own announced address, routed through a VPN": {[]string{eth1, wg0}, []string{eth1}, []string{wg0}, []string{eth1, wg0}},
		"own announced address behind the first":      {[]string{wg0, eth0, eth1}, []string{eth1}, []string{eth0}, []string{eth1, wg0, eth0}},
		"a second announced address changes nothing":  {[]string{eth0, eth1}, []string{"198.51.100.1", eth1}, []string{eth0}, []string{eth0, eth1}},
		"IPv6 keeps its place":                        {[]string{v6, wg0, v6, eth0}, []string{eth1}, []string{eth0}, []string{v6, eth0, wg0, v6}},
		"IPv6 only":                                   {[]string{v6}, []string{eth1}, []string{eth0}, []string{v6}},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			var addrs []net.Addr
			for _, a := range c.addrs {
				addrs = append(addrs, &net.UDPAddr{IP: net.ParseIP(a), Port: 50000})
			}
			var got []string
			for _, a := range reachableFirst(addrs, ipv4s(c.announced), ipv4s(c.routed)) {
				got = append(got, a.(*net.UDPAddr).IP.String())
			}
			if !slices.Equal(got, c.want) {
				t.Fatalf("got %v, want %v", got, c.want)
			}
		})
	}
}

func TestParseDefaultRoutes(t *testing.T) {
	const header = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n"
	cases := map[string]struct {
		table string
		want  []string
	}{
		"container on two networks": {header +
			"eth1\t00000000\t010013AC\t0003\t0\t0\t0\t00000000\t0\t0\t0\n" +
			"eth1\t000013AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n" +
			"eth0\t000014AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n", []string{"eth1"}},
		"two default routes": {header +
			"eth0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0\n" +
			"wlan0\t00000000\t0101A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0\n" +
			"eth0\t00000000\t0201A8C0\t0003\t0\t0\t700\t00000000\t0\t0\t0\n", []string{"eth0", "wlan0"}},
		"half routes of a VPN are not default routes": {header +
			"tun0\t00000000\t0100080A\t0003\t0\t0\t0\t00000080\t0\t0\t0\n", nil},
		"unreachable or down": {header +
			"*\t00000000\t00000000\t0200\t0\t0\t0\t00000000\t0\t0\t0\n" +
			"eth0\t00000000\t00000000\t0201\t0\t0\t0\t00000000\t0\t0\t0\n", nil},
		"internal network only": {header + "eth0\t000014AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n", nil},
		"empty":                 {"", nil},
		"malformed":             {header + "eth0\t00000000\n" + "eth0\t00000000\t0\tzz\t0\t0\t0\t00000000\n", nil},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			if got := parseDefaultRoutes(strings.NewReader(c.table)); !slices.Equal(got, c.want) {
				t.Fatalf("got %v, want %v", got, c.want)
			}
		})
	}
}
