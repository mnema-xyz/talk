package repo

import (
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func platformCompose(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(repoRoot(t), "deploy", "platforms", name, "docker-compose.yml"))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// The Caddy stack puts the proxy on a fixed address and trusts exactly that
// address by default; with an empty list every member would share the proxy's
// address (login lockouts and rate limits would hit everybody at once).
func TestVPSCaddyStackTrustsOnlyItsProxy(t *testing.T) {
	compose := platformCompose(t, "vps-caddy")
	m := regexp.MustCompile(`TRUSTED_PROXY_CIDRS=\$\{TRUSTED_PROXY_CIDRS:-(.*)\}`).FindStringSubmatch(compose)
	if m != nil {
		// The default names the proxy address variable; resolve it with its own default.
		m[1] = regexp.MustCompile(`\$\{CADDY_IPV4:-([^}]*)\}`).ReplaceAllString(m[1], "$1")
	}
	if m == nil || m[1] == "" {
		t.Fatal("vps-caddy must default TRUSTED_PROXY_CIDRS to the proxy's address")
	}
	prefix, err := netip.ParsePrefix(m[1])
	if err != nil {
		t.Fatal(err)
	}
	if prefix.Bits() != prefix.Addr().BitLen() {
		t.Fatalf("default %s trusts a range, not the one proxy", m[1])
	}
	if !strings.Contains(compose, "ipv4_address: ${CADDY_IPV4:-"+prefix.Addr().String()+"}") {
		t.Fatalf("caddy does not have the fixed address %s that the default trusts", prefix.Addr())
	}
}

// Coolify and Dokploy route through Traefik, which drops a container from its
// routes while it is unhealthy. Chat works without the object storage, so the
// check must not fail with it (doc/deployment.md, health probes).
func TestTheTemplateBehindARoutingProxyChecksLivenessOnly(t *testing.T) {
	compose := platformCompose(t, "coolify")
	if !strings.Contains(compose, "http://127.0.0.1:8080/api/health/live ") || strings.Contains(compose, ":8080/api/health ") {
		t.Error("the app's health check must ask /api/health/live")
	}
}

// Every template publishes the app port the same way, so PUBLISH_ADDR (which
// the platform notes tell the user to set) works in all of them that publish it.
func TestPlatformTemplatesPublishTheAppPortThroughPublishAddr(t *testing.T) {
	const line = `"${PUBLISH_ADDR:-127.0.0.1}:${PORT:-8080}:8080/tcp"`
	for _, name := range []string{"portainer", "synology"} {
		if !strings.Contains(platformCompose(t, name), line) {
			t.Errorf("%s: the app port line must be %s", name, line)
		}
	}
}
