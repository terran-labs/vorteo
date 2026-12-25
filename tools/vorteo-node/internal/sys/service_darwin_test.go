//go:build darwin

package sys

import (
	"errors"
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
	prevName, prevPrint := currentUsername, launchctlPrint
	currentUsername = func() string { return "aubrey" }
	t.Cleanup(func() {
		launchDaemonsDir, effectiveUID, currentUsername, launchctlPrint = prevDir, prevUID, prevName, prevPrint
	})
	// What launchd has loaded, by target. A target that is absent is not loaded.
	const system = "system/com.terranlabs.vorteo.node"
	agent := fmt.Sprintf("gui/%d/com.terranlabs.vorteo.node", os.Getuid())
	describe := func(properties string) string {
		return system + " = {\n\tprogram = /state/current\n\tusername = aubrey\n\tpid = 12974\n\tproperties = " + properties + "\n}\n"
	}
	loaded := map[string]string{system: describe("keepalive | runatload")}
	launchctlPrint = func(target string) ([]byte, error) {
		if text, ok := loaded[target]; ok {
			return []byte(text), nil
		}
		return nil, errors.New("not loaded")
	}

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
	// launchd refuses a helper in the per-user domain that does not declare this.
	if !strings.Contains(confirmSessionTypes(), "Background") {
		t.Fatal("the update helper must declare that it runs without a desktop session")
	}

	// The file says KeepAlive, but launchd still runs the job it loaded before that edit: an exit
	// would leave the Node stopped, so the update is refused first.
	loaded[system] = describe("runatload")
	if err := ServiceRestartPrecheck(); err == nil || !strings.Contains(err.Error(), "KeepAlive") {
		t.Fatalf("expected a KeepAlive refusal, got %v", err)
	}
	loaded[system] = describe("keepalive | runatload")

	// On a shared Mac the same label may run root's or another user's Node. That is not ours.
	currentUsername = func() string { return "someone-else" }
	if got := launchdPlistPath(); got != "" {
		t.Fatalf("another user's system unit was taken for our own: %q", got)
	}

	// A unit only root can read: launchd itself is asked for the user and the program.
	if err := os.Chmod(sysPlist, 0); err != nil {
		t.Fatal(err)
	}
	if os.Getuid() != 0 {
		if got := launchdPlistPath(); got != "" {
			t.Fatalf("another user's unreadable unit was taken for our own: %q", got)
		}
		currentUsername = func() string { return "aubrey" }
		if got := ServiceExecutablePath(); got != "/state/current" {
			t.Fatalf("unreadable unit: program from launchd, got %q", got)
		}
	}
	currentUsername = func() string { return "aubrey" }
	if err := os.Chmod(sysPlist, 0644); err != nil {
		t.Fatal(err)
	}

	// An installer can leave a LaunchAgent file beside the system service: the loaded one counts.
	agents := filepath.Join(home, "Library", "LaunchAgents")
	if err := os.MkdirAll(agents, 0755); err != nil {
		t.Fatal(err)
	}
	userPlist := filepath.Join(agents, "com.terranlabs.vorteo.node.plist")
	if err := os.WriteFile(userPlist, []byte(unit("<true/>")), 0644); err != nil {
		t.Fatal(err)
	}
	if got := launchdPlistPath(); got != sysPlist {
		t.Fatalf("the loaded system service should win over a leftover file, got %q", got)
	}
	loaded[agent] = "loaded"
	if got := launchdPlistPath(); got != userPlist || unprivilegedSystemService() {
		t.Fatalf("the user's loaded LaunchAgent should win, got %q", got)
	}
	effectiveUID = func() int { return 0 }
	if got := launchdPlistPath(); got != sysPlist {
		t.Fatalf("root should use the system unit, got %q", got)
	}
	if unprivilegedSystemService() || confirmDomain() != "system" {
		t.Fatal("root keeps the system domain and the launchd restart")
	}
}
