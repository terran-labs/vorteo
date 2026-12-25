package cli

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/audit"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/daemon"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/identity"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/protocol"
)

func TestDoctorLiveProbeAndSelfCertIsolation(t *testing.T) {
	tmp := t.TempDir()
	stateDir := filepath.Join(tmp, "state")
	workRoot := filepath.Join(tmp, "work")

	store, err := identity.Init(stateDir, identity.Config{
		Name:         "test-worker",
		Profile:      protocol.ProfileScopedUser,
		AllowedRoots: []string{workRoot},
		ListenAddr:   "127.0.0.1:0",
	})
	if err != nil {
		t.Fatalf("init store: %v", err)
	}

	d, err := daemon.New(store)
	if err != nil {
		t.Fatalf("new daemon: %v", err)
	}
	defer d.Close()

	ln, err := tls.Listen("tcp", "127.0.0.1:0", store.ServerTLSConfig())
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	listenAddr := ln.Addr().String()

	cfg := store.Config()
	cfg.ListenAddr = listenAddr
	if err := identity.SaveJSON(store.Path("config.json"), cfg); err != nil {
		t.Fatalf("save config: %v", err)
	}
	store, err = identity.Open(stateDir)
	if err != nil {
		t.Fatalf("reopen store: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	serveErr := make(chan error, 1)
	go func() {
		serveErr <- d.ServeListener(ctx, ln)
	}()

	health, err := probeLiveHealth(store, 3*time.Second)
	if err != nil {
		t.Fatalf("expected live probe to pass, got: %v", err)
	}
	if !health.OK || health.NodeID != cfg.NodeID || health.Fingerprint != store.FP || health.Profile != protocol.ProfileScopedUser {
		t.Fatalf("unexpected live health payload: %+v", health)
	}

	if err := cmdDoctor([]string{"--state", stateDir, "--live", "--expect-profile", "scoped-user"}); err != nil {
		t.Fatalf("expected cmdDoctor --live to pass, got: %v", err)
	}
	if err := cmdDoctor([]string{"--state", stateDir, "--live", "--expect-profile", "full-user"}); err == nil {
		t.Fatal("expected cmdDoctor --live to fail on profile mismatch")
	}

	certPEM, err := store.CertPEM()
	if err != nil {
		t.Fatalf("cert pem: %v", err)
	}
	tlsCfg, err := store.ClientTLSConfig(store.FP, certPEM)
	if err != nil {
		t.Fatalf("client tls: %v", err)
	}
	client := &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{TLSClientConfig: tlsCfg}}
	resp, err := client.Get("https://" + listenAddr + "/v1/status")
	if err != nil {
		t.Fatalf("request /v1/status: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected self-cert /v1/status to be forbidden (403), got %d", resp.StatusCode)
	}

	cancel()
	<-serveErr

	if _, err := probeLiveHealth(store, 1*time.Second); err == nil {
		t.Fatal("expected live probe to fail against stopped daemon")
	}
	if err := cmdDoctor([]string{"--state", stateDir, "--live", "--expect-profile", "scoped-user", "--timeout", "1s"}); err == nil {
		t.Fatal("expected cmdDoctor --live to fail non-zero against stopped daemon")
	}
	b, _ := json.Marshal(health)
	if len(b) == 0 {
		t.Fatal("expected non-empty health JSON")
	}
}

func TestInstallDemoFreshInPlaceUpgradeAndAgentMode(t *testing.T) {
	// 1. --demo succeeds without touching any files.
	if err := Run([]string{"install", "--demo"}); err != nil {
		t.Fatalf("install --demo failed: %v", err)
	}

	tmp := t.TempDir()
	stateDir := filepath.Join(tmp, "worker-state")

	// 2. --non-interactive without --yes returns exit code 3 with agent questions.
	err := Run([]string{"install", "--state", stateDir, "--non-interactive", "--no-service"})
	var exitErr *ExitError
	if !errors.As(err, &exitErr) || exitErr.Code != 3 {
		t.Fatalf("expected ExitError(3) in --non-interactive mode, got %v", err)
	}
	if _, statErr := os.Stat(filepath.Join(stateDir, "config.json")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatal("non-interactive question exit must not create state files")
	}

	// 3. Fresh install --yes --no-service creates identity & config.
	if err := Run([]string{
		"install",
		"--state", stateDir,
		"--name", "m5-test",
		"--profile", "full-user",
		"--governor", "none",
		"--min-free-disk", "25G",
		"--yes",
		"--no-service",
	}); err != nil {
		t.Fatalf("fresh install failed: %v", err)
	}
	store1, err := identity.Open(stateDir)
	if err != nil {
		t.Fatalf("open freshly installed store: %v", err)
	}
	origNodeID := store1.Config().NodeID
	origFP := store1.FP
	if store1.Config().MinFreeDiskBytes != 25<<30 {
		t.Fatalf("expected 25G min-free-disk, got %d", store1.Config().MinFreeDiskBytes)
	}

	// 4. In-place upgrade preserves nodeId + fingerprint while updating governor config.
	if err := Run([]string{
		"upgrade",
		"--state", stateDir,
		"--governor", "steward",
		"--yes",
		"--no-service",
	}); err != nil {
		t.Fatalf("in-place upgrade failed: %v", err)
	}
	store2, err := identity.Open(stateDir)
	if err != nil {
		t.Fatalf("reopen upgraded store: %v", err)
	}
	if store2.Config().NodeID != origNodeID || store2.FP != origFP {
		t.Fatalf("in-place upgrade changed identity! before=(%s,%s) after=(%s,%s)", origNodeID, origFP, store2.Config().NodeID, store2.FP)
	}
	if store2.Config().Governor != "steward" {
		t.Fatalf("expected upgraded governor=steward, got %q", store2.Config().Governor)
	}

	// 5. multi-tenant-system is rejected cleanly in init.
	if err := Run([]string{"init", "--state", filepath.Join(tmp, "mt"), "--profile", "multi-tenant-system"}); err == nil {
		t.Fatal("expected init to reject removed multi-tenant-system profile")
	}

	// 6. Non-TTY install without --yes and without --profile fails closed.
	freshNoYes := filepath.Join(tmp, "no-yes")
	if err := Run([]string{"install", "--state", freshNoYes, "--no-service"}); err == nil {
		t.Fatal("expected non-TTY install without --yes or --profile to fail closed")
	}
	if _, statErr := os.Stat(filepath.Join(freshNoYes, "config.json")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatal("failed non-TTY install must not create config.json")
	}
}

func TestInstallRefusesToOverwriteBrokenOrLegacyStateDir(t *testing.T) {
	tmp := t.TempDir()

	// Case A: Legacy multi-tenant-system state dir with existing peer must fail closed without touching config.json.
	mtDir := filepath.Join(tmp, "legacy-mt")
	if err := os.MkdirAll(mtDir, 0700); err != nil {
		t.Fatal(err)
	}
	legacyCfg := `{"nodeId":"node_legacy_mt","name":"shared","profile":"multi-tenant-system","auditMode":"strict","listenAddr":"100.64.0.1:9443"}`
	if err := os.WriteFile(filepath.Join(mtDir, "config.json"), []byte(legacyCfg), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(mtDir, "peers.json"), []byte(`[{"hostId":"srv_old","tenant":"alice"}]`), 0600); err != nil {
		t.Fatal(err)
	}
	err := Run([]string{"install", "--state", mtDir, "--yes", "--no-service"})
	if err == nil || !strings.Contains(err.Error(), "multi-tenant-system") {
		t.Fatalf("expected multi-tenant-system refusal error, got %v", err)
	}
	gotCfg, _ := os.ReadFile(filepath.Join(mtDir, "config.json"))
	if string(gotCfg) != legacyCfg {
		t.Fatalf("legacy config.json was overwritten! got:\n%s", string(gotCfg))
	}

	// Case B: Healthy full-user dir whose permissions drifted to 0750 must fail closed without resetting config.json.
	permDir := filepath.Join(tmp, "perm-drift")
	if err := Run([]string{"install", "--state", permDir, "--profile", "full-user", "--yes", "--no-service"}); err != nil {
		t.Fatalf("seed full-user state: %v", err)
	}
	origCfg, err := os.ReadFile(filepath.Join(permDir, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(permDir, 0750); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(permDir, 0700) })
	if err := Run([]string{"install", "--state", permDir, "--yes", "--no-service"}); err == nil {
		t.Fatal("expected install to fail closed on 0750 state dir instead of resetting it")
	}
	afterCfg, _ := os.ReadFile(filepath.Join(permDir, "config.json"))
	if !bytes.Equal(origCfg, afterCfg) {
		t.Fatal("install overwrote existing config.json after Open failed on 0750 dir")
	}
}

func TestVersionOutputRetainsLegacyTokenForSelfUpdate(t *testing.T) {
	origStdout := os.Stdout
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout = w
	runErr := Run([]string{"version"})
	_ = w.Close()
	os.Stdout = origStdout
	if runErr != nil {
		t.Fatalf("version failed: %v", runErr)
	}
	out, _ := io.ReadAll(r)
	s := string(out)
	if !strings.HasPrefix(s, "vorteo-node ") {
		t.Fatalf("version output must start with 'vorteo-node ' so legacy updaters accept it, got %q", s)
	}
	if !strings.Contains(s, "wire v") {
		t.Fatalf("version output must include wire version metadata, got %q", s)
	}
	// Verify both the legacy parser (checks "vorteo-node ") and newer parser (checks
	// "vorteo-worker " || "vorteo-node ") accept this output.
	legacyAccepted := strings.Contains(s, "vorteo-node ")
	newerAccepted := strings.Contains(s, "vorteo-worker ") || strings.Contains(s, "vorteo-node ")
	if !legacyAccepted || !newerAccepted {
		t.Fatalf("version output %q failed updater compatibility check", s)
	}
}

// Nodes already in use run exactly this command on a new version before they install it.
func TestAuditVerifyKeepsTheCommandThatUpdatesRelyOn(t *testing.T) {
	store, err := identity.Init(t.TempDir(), identity.Config{Name: "n", Profile: protocol.ProfileFullUser, ListenAddr: "127.0.0.1:0"})
	if err != nil {
		t.Fatal(err)
	}
	log, err := audit.Open(store.Path("audit"), store.Config().NodeID, store.FP, store.Key, protocol.AuditModeBuffered)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := log.Append(audit.Event{Action: "test"}); err != nil {
		t.Fatal(err)
	}
	if err := log.Close(); err != nil {
		t.Fatal(err)
	}
	events := store.Path("audit", "events.jsonl")
	verify := []string{"audit", "verify", "--cert", store.Path("node.crt"), "--log", events, "--checkpoint", store.Path("audit", "head.json")}
	if code := Main(verify); code != 0 {
		t.Fatalf("a valid log exits %d", code)
	}
	if err := os.WriteFile(events, []byte("{}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if code := Main(verify); code == 0 {
		t.Fatal("a broken log exits 0")
	}
}
