package repo

import (
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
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

// A setting that the documentation tells owners to put in .env only works when
// the compose file passes it on: every compose file that lists the environment
// of the app (it passes TRUSTED_PROXY_CIDRS) must also pass HSTS_INCLUDE_SUBDOMAINS.
func TestEveryComposeFileThatListsTheAppEnvironmentPassesTheHSTSSwitch(t *testing.T) {
	root := repoRoot(t)
	files, err := filepath.Glob(filepath.Join(root, "deploy", "platforms", "*", "docker-compose.yml"))
	if err != nil {
		t.Fatal(err)
	}
	files = append(files, filepath.Join(root, "docker-compose.yml"))
	checked := 0
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(b), "- TRUSTED_PROXY_CIDRS=") {
			continue
		}
		checked++
		if !strings.Contains(string(b), "- HSTS_INCLUDE_SUBDOMAINS=${HSTS_INCLUDE_SUBDOMAINS:-false}") {
			t.Errorf("%s passes TRUSTED_PROXY_CIDRS but not HSTS_INCLUDE_SUBDOMAINS: the switch would be ignored there", f)
		}
	}
	if checked < 5 {
		t.Fatalf("only %d compose files list the app environment; the root file and four platform templates were expected", checked)
	}
}

// composeFiles returns the text of the main compose file and of every platform
// template, by path relative to the repository.
func composeFiles(t *testing.T) map[string]string {
	t.Helper()
	root := repoRoot(t)
	paths, err := filepath.Glob(filepath.Join(root, "deploy", "platforms", "*", "docker-compose.yml"))
	if err != nil {
		t.Fatal(err)
	}
	if len(paths) < 4 {
		t.Fatalf("only %d platform templates found, four were expected", len(paths))
	}
	files := map[string]string{}
	for _, p := range append(paths, filepath.Join(root, "docker-compose.yml")) {
		b, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			t.Fatal(err)
		}
		files[filepath.ToSlash(rel)] = string(b)
	}
	return files
}

// composeBlock returns the lines below "key:" at the given indentation, without
// comments: the settings of a service or of one of its sections.
func composeBlock(text, key string, indent int) string {
	head := strings.Repeat(" ", indent) + key + ":"
	var out []string
	inside := false
	for line := range strings.Lines(text) {
		line = strings.TrimRight(line, "\n")
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if len(line)-len(strings.TrimLeft(line, " ")) <= indent {
			inside = line == head || strings.HasPrefix(line, head+" ")
		}
		if inside {
			out = append(out, line)
		}
	}
	return strings.Join(out, "\n")
}

// How a stack stops and starts must not depend on the platform it runs on: the
// time the app gets to stop, what the app waits for, and what "healthy" means
// for the storage are the same in the main file and in every template.
func TestEveryComposeFileStopsAndStartsTheStackAlike(t *testing.T) {
	files := composeFiles(t)
	const mainFile = "docker-compose.yml"
	for _, setting := range []struct{ service, section string }{
		{"app", "stop_grace_period"},
		{"app", "depends_on"},
		{"seaweedfs", "stop_grace_period"},
		{"seaweedfs", "healthcheck"},
	} {
		read := func(file string) string {
			return composeBlock(composeBlock(files[file], setting.service, 2), setting.section, 4)
		}
		want := read(mainFile)
		if want == "" {
			t.Errorf("%s: %s has no %s", mainFile, setting.service, setting.section)
			continue
		}
		for file := range files {
			if got := read(file); got != want {
				t.Errorf("%s: %s of %s is\n%s\nbut %s has\n%s", file, setting.section, setting.service, got, mainFile, want)
			}
		}
	}
}

// Chat works without the object storage. If the app waited for a healthy
// storage, Compose would not start it at all while the storage is broken.
func TestABrokenStorageDoesNotKeepTheAppFromStarting(t *testing.T) {
	for file, text := range composeFiles(t) {
		deps := composeBlock(composeBlock(text, "app", 2), "depends_on", 4)
		if !strings.Contains(deps, "seaweedfs:\n        condition: service_started") {
			t.Errorf("%s: the app must depend on a started, not a healthy storage:\n%s", file, deps)
		}
	}
}

// A clean stop of the storage was measured at 12 to 31 s. Docker kills a
// container that has not stopped by the end of its stop_grace_period.
func TestTheStorageGetsLongerToStopThanItWasMeasuredToNeed(t *testing.T) {
	const slowestCleanStop = 31 * time.Second
	for file, text := range composeFiles(t) {
		line := composeBlock(composeBlock(text, "seaweedfs", 2), "stop_grace_period", 4)
		grace, err := time.ParseDuration(strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(line), "stop_grace_period:")))
		if err != nil {
			t.Errorf("%s: seaweedfs has no usable stop_grace_period (%q)", file, line)
			continue
		}
		if grace < slowestCleanStop*3/2 {
			t.Errorf("%s: %s leaves too little margin over the %s a clean stop took", file, grace, slowestCleanStop)
		}
	}
}

// Without a leader the storage answers but reads and stores nothing, for 10 to
// 20 s after every start on a volume with data. The check must notice that and
// must not turn into "unhealthy" while an old volume is still starting.
func TestTheStorageCheckAsksForALeaderAndGivesOldVolumesTime(t *testing.T) {
	check := composeBlock(composeBlock(composeFiles(t)["docker-compose.yml"], "seaweedfs", 2), "healthcheck", 4)
	for _, want := range []string{"127.0.0.1:9333/readyz", "127.0.0.1:8333/healthz", "start_period: 120s"} {
		if !strings.Contains(check, want) {
			t.Errorf("the storage health check lacks %q:\n%s", want, check)
		}
	}
	if strings.Contains(check, "/dir/assign") {
		t.Error("the storage health check must not write: /dir/assign creates volumes and fails on a full disk")
	}
}

// A minor tag stops moving once the next minor release is out: a template that
// still names it installs a version without later fixes. The templates may be
// ahead of version.txt, in the change that brings the next minor release.
func TestPlatformTemplatesNameTheCurrentMinorRelease(t *testing.T) {
	root := repoRoot(t)
	version := readDoc(t, filepath.Join(root, "version.txt"))
	var major, minor int
	if _, err := fmt.Sscanf(version, "%d.%d.", &major, &minor); err != nil {
		t.Fatalf("version.txt holds %q: %v", version, err)
	}
	texts := composeFiles(t)
	delete(texts, "docker-compose.yml") // built locally or written by the setup assistant
	texts["deploy/platforms/README.md"] = readDoc(t, filepath.Join(root, "deploy", "platforms", "README.md"))
	for file, text := range texts {
		tags := regexp.MustCompile(`mnema-talk:(\d+)\.(\d+)\b`).FindAllStringSubmatch(text, -1)
		if len(tags) == 0 {
			t.Errorf("%s names no minor release of mnema-talk", file)
		}
		for _, tag := range tags {
			ma, _ := strconv.Atoi(tag[1])
			mi, _ := strconv.Atoi(tag[2])
			if ma < major || (ma == major && mi < minor) {
				t.Errorf("%s names %s, but the current release is %d.%d: change it to the current minor release", file, tag[0], major, minor)
			}
		}
	}
}
