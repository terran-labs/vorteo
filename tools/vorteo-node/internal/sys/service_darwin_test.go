//go:build darwin

package sys

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A headless install (`vorteo-node service --system --user <user>`) is a system service that
// runs the Node as an ordinary user. The Node must find that unit, restart by exiting, and keep
// its update helper out of the system domain, which only root may change.
func TestSystemServiceRunningAsOrdinaryUser(t *testing.T) {
	daemons := t.TempDir()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("VORTEO_NODE_SERVICE_LABEL", "")
	prevDir, prevUID := launchDaemonsDir, effectiveUID
	launchDaemonsDir = daemons
	effectiveUID = func() int { return 503 }
	t.Cleanup(func() { launchDaemonsDir, effectiveUID = prevDir, prevUID })

	if got := launchdPlistPath(); got != "" {
		t.Fatalf("expected no unit before install, got %q", got)
	}
	unit := func(keepAlive string) string {
		return `<plist><dict><key>KeepAlive</key>` + keepAlive +
			`<key>ProgramArguments</key><array><string>/state/current</string><string>serve</string></array>` +
			`<key>UserName</key><string>aubrey</string></dict></plist>`
	}
	sysPlist := filepath.Join(daemons, "com.terranlabs.vorteo.node.plist")
	if err := os.WriteFile(sysPlist, []byte(unit("<true/>")), 0644); err != nil {
		t.Fatal(err)
	}
	if got := ServiceExecutablePath(); got != "/state/current" {
		t.Fatalf("an ordinary user must read the system unit, got %q", got)
	}
	if got := launchdTarget(); got != "system/com.terranlabs.vorteo.node" {
		t.Fatalf("unexpected service target %q", got)
	}
	if !unprivilegedSystemService() {
		t.Fatal("expected the unprivileged system service shape")
	}
	if got, want := confirmDomain(), fmt.Sprintf("user/%d", os.Getuid()); got != want {
		t.Fatalf("helper domain %q, want %q", got, want)
	}
	if err := ServiceRestartPrecheck(); err != nil {
		t.Fatalf("KeepAlive unit must be accepted: %v", err)
	}

	// Without KeepAlive an exit would leave the Node stopped, so the update is refused first.
	if err := os.WriteFile(sysPlist, []byte(unit("<false/>")), 0644); err != nil {
		t.Fatal(err)
	}
	if err := ServiceRestartPrecheck(); err == nil || !strings.Contains(err.Error(), "KeepAlive") {
		t.Fatalf("expected a KeepAlive refusal, got %v", err)
	}

	// A unit only root can read: launchd itself is asked for the program and KeepAlive.
	if err := os.Chmod(sysPlist, 0); err != nil {
		t.Fatal(err)
	}
	prevPrint := launchctlPrint
	t.Cleanup(func() { launchctlPrint = prevPrint })
	described := "system/com.terranlabs.vorteo.node = {\n\tprogram = /state/current\n\tpid = 12974\n\tproperties = keepalive | runatload\n}\n"
	launchctlPrint = func(string) ([]byte, error) { return []byte(described), nil }
	if os.Getuid() != 0 {
		if got := ServiceExecutablePath(); got != "/state/current" {
			t.Fatalf("unreadable unit: program from launchd, got %q", got)
		}
		if err := ServiceRestartPrecheck(); err != nil {
			t.Fatalf("unreadable unit with keepalive must be accepted: %v", err)
		}
		described = strings.Replace(described, "keepalive | ", "", 1)
		if err := ServiceRestartPrecheck(); err == nil {
			t.Fatal("unreadable unit without keepalive must be refused")
		}
	}
	if err := os.Chmod(sysPlist, 0644); err != nil {
		t.Fatal(err)
	}

	// The user's own LaunchAgent still wins when both exist, and root keeps the system domain.
	agents := filepath.Join(home, "Library", "LaunchAgents")
	if err := os.MkdirAll(agents, 0755); err != nil {
		t.Fatal(err)
	}
	userPlist := filepath.Join(agents, "com.terranlabs.vorteo.node.plist")
	if err := os.WriteFile(userPlist, []byte(unit("<true/>")), 0644); err != nil {
		t.Fatal(err)
	}
	if got := launchdPlistPath(); got != userPlist {
		t.Fatalf("user unit should win for an ordinary user, got %q", got)
	}
	if unprivilegedSystemService() {
		t.Fatal("a user LaunchAgent is not the system service shape")
	}
	effectiveUID = func() int { return 0 }
	if got := launchdPlistPath(); got != sysPlist {
		t.Fatalf("root should use the system unit, got %q", got)
	}
	if unprivilegedSystemService() || confirmDomain() != "system" {
		t.Fatal("root keeps the system domain and the launchd restart")
	}
}
