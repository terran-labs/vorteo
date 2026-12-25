package daemon

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/identity"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/protocol"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/updater"
)

func TestValidateManifestURL(t *testing.T) {
	allowed := []string{
		"https://github.com/terran-labs/vorteo/releases/download/node-26.12.15-beta.11/beta.json",
		"https://github.com/terran-labs/vorteo/releases/download/node-26.12.15/stable.json",
	}
	for _, u := range allowed {
		if err := ValidateManifestURL(u, ""); err != nil {
			t.Fatalf("expected %q to be allowed, got: %v", u, err)
		}
	}

	denied := []string{
		"https://evil.example.com/node-1/beta.json",
		"https://github.com/terran-labs/vorteo/releases/download/node-1/../other/beta.json",
		"https://github.com/terran-labs/vorteo/releases/download/release-26.12.15/beta.json",
		"https://github.com/terran-labs/vorteo/releases/download/node-1/beta.json?x=1",
		"http://github.com/terran-labs/vorteo/releases/download/node-1/beta.json",
	}
	for _, u := range denied {
		if err := ValidateManifestURL(u, ""); err == nil {
			t.Fatalf("expected %q to be denied, got nil", u)
		}
	}

	if err := ValidateManifestURL("http://127.0.0.1:8080/beta.json", "http://127.0.0.1:8080/beta.json"); err != nil {
		t.Fatalf("configured loopback URL should be allowed: %v", err)
	}
}

func startUpdateTestDaemon(t *testing.T, stateDir string, prof protocol.ExecutionProfile, cfgMut func(*identity.Config), peerCaps []protocol.Capability) (*NodeDaemon, *http.Client, string, func()) {
	t.Helper()
	if stateDir == "" {
		// Short /tmp dir keeps control.sock under macOS 104-byte sun_path limit.
		tmp, err := os.MkdirTemp("/tmp", "vn-upd-*")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(tmp) })
		stateDir = filepath.Join(tmp, "st")
	}
	cfg := identity.Config{
		Name:          "update-test-worker",
		Profile:       prof,
		AuditMode:     protocol.AuditModeBuffered,
		ListenAddr:    "127.0.0.1:0",
		UpdateChannel: "beta",
	}
	if prof == protocol.ProfileScopedUser {
		root := filepath.Join(t.TempDir(), "ws")
		if err := os.MkdirAll(root, 0755); err != nil {
			t.Fatal(err)
		}
		cfg.AllowedRoots = []string{root}
	}
	if cfgMut != nil {
		cfgMut(&cfg)
	}
	store, err := identity.Init(stateDir, cfg)
	if err != nil {
		t.Fatalf("identity.Init: %v", err)
	}

	certPEM, keyPEM, hostFP, err := identity.GenerateSelfSignedCert("test-host")
	if err != nil {
		t.Fatalf("GenerateSelfSignedCert: %v", err)
	}
	hostCert, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		t.Fatalf("X509KeyPair: %v", err)
	}
	if err := store.AddOrUpdatePeer(identity.PeerGrant{
		HostID:       "host_test",
		Label:        "Test Host",
		Fingerprint:  hostFP,
		CertPEM:      string(certPEM),
		Direction:    "inbound",
		Tenant:       "host_test",
		Capabilities: peerCaps,
	}); err != nil {
		t.Fatalf("AddOrUpdatePeer: %v", err)
	}

	ln, err := tls.Listen("tcp", "127.0.0.1:0", store.ServerTLSConfig())
	if err != nil {
		t.Fatalf("tls.Listen: %v", err)
	}
	actualAddr := ln.Addr().String()
	// Persist bound port so self-pinned ProbeLiveDaemonVersion can dial /v1/health.
	if err := store.UpdateConfig(func(c *identity.Config) error {
		c.ListenAddr = actualAddr
		return nil
	}); err != nil {
		t.Fatalf("UpdateConfig listenAddr: %v", err)
	}

	d, err := New(store)
	if err != nil {
		t.Fatalf("daemon.New: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	d.Scheduler.Start(ctx)
	if err := d.StartLocalControl(ctx, LocalControlSocketPath(stateDir)); err != nil {
		t.Fatalf("StartLocalControl: %v", err)
	}
	go func() { _ = d.ServeListener(ctx, ln) }()

	client := &http.Client{
		Timeout: 10 * time.Second,
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{
				MinVersion:         tls.VersionTLS13,
				Certificates:       []tls.Certificate{hostCert},
				InsecureSkipVerify: true,
				VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
					if len(rawCerts) == 0 || identity.FingerprintDER(rawCerts[0]) != store.FP {
						return errors.New("unexpected node fingerprint")
					}
					return nil
				},
			},
		},
	}

	cleanup := func() {
		cancel()
		_ = ln.Close()
		_ = d.Close()
	}
	return d, client, "https://" + actualAddr, cleanup
}

func TestHostUpdatePolicyChannelAndServicePreconditions(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubHex := hex.EncodeToString(pub)

	// 1. scoped-user refuses host-initiated updates by default (403).
	_, scopedClient, scopedBase, scopedCleanup := startUpdateTestDaemon(
		t, "", protocol.ProfileScopedUser,
		func(c *identity.Config) { c.UpdatePublicKey = pubHex },
		[]protocol.Capability{protocol.CapTelemetry, protocol.CapFSRead, protocol.CapSelfUpdate},
	)
	defer scopedCleanup()

	resp, err := scopedClient.Post(scopedBase+"/v1/update", "application/json", bytes.NewBufferString(`{"channel":"beta","dryRun":true}`))
	if err != nil {
		t.Fatalf("POST /v1/update (scoped-user): %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("scoped-user /v1/update status = %d, want 403", resp.StatusCode)
	}

	// 2. full-user with explicit allowHostUpdates=false refuses (403).
	disabled := false
	_, disClient, disBase, disCleanup := startUpdateTestDaemon(
		t, "", protocol.ProfileFullUser,
		func(c *identity.Config) {
			c.UpdatePublicKey = pubHex
			c.AllowHostUpdates = &disabled
		},
		[]protocol.Capability{protocol.CapTelemetry, protocol.CapDrain, protocol.CapSelfUpdate},
	)
	defer disCleanup()

	resp, err = disClient.Post(disBase+"/v1/update", "application/json", bytes.NewBufferString(`{"channel":"beta","dryRun":true}`))
	if err != nil {
		t.Fatalf("POST /v1/update (disabled): %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("disabled /v1/update status = %d, want 403", resp.StatusCode)
	}

	// 3. S2 (channel mismatch), S3 (unregistered service / non-current binary), untrusted URL, and tampered sig.
	badManifestSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sm, _ := updater.SignManifest(updater.ManifestPayload{
			Channel:     "beta",
			Version:     "99.0.0-beta.1",
			WireVersion: 1,
			PublishedAt: time.Now().Unix(),
			Artifacts:   map[string]updater.Artifact{},
		}, priv)
		sm.Payload = []byte(`{"channel":"beta","version":"99.0.0-beta.2","wireVersion":1,"publishedAt":1,"artifacts":{}}`)
		_ = json.NewEncoder(w).Encode(sm)
	}))
	defer badManifestSrv.Close()

	manifestURL := badManifestSrv.URL + "/beta.json"
	d, client, baseURL, cleanup := startUpdateTestDaemon(
		t, "", protocol.ProfileFullUser,
		func(c *identity.Config) {
			c.UpdatePublicKey = pubHex
			c.UpdateManifestURL = manifestURL
		},
		[]protocol.Capability{protocol.CapTelemetry, protocol.CapDrain},
	)
	defer cleanup()
	d.updater.httpClient = badManifestSrv.Client()
	d.updater.serviceRegFn = func() bool { return false }

	// A custom source opts out of following, even for an authorized peer.
	resp, err = client.Post(baseURL+"/v1/update", "application/json", bytes.NewBufferString(`{"followHostRelease":true,"tag":"node-26.12.15-beta.17","dryRun":true}`))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("automatic update with custom source: %d", resp.StatusCode)
	}

	// S3: Non-dryRun refused with 412 when running outside current / no service registered.
	resp, err = client.Post(baseURL+"/v1/update", "application/json", bytes.NewBufferString(`{"channel":"beta"}`))
	if err != nil {
		t.Fatalf("POST /v1/update (no service): %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusPreconditionFailed {
		t.Fatalf("unmanaged runtime /v1/update status = %d, want 412", resp.StatusCode)
	}

	// S2: Remote channel override ("stable" on a "beta" Worker) refused with 400.
	resp, err = client.Post(baseURL+"/v1/update", "application/json", bytes.NewBufferString(`{"channel":"stable","dryRun":true}`))
	if err != nil {
		t.Fatalf("POST /v1/update (channel mismatch): %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("channel override /v1/update status = %d, want 400", resp.StatusCode)
	}

	// Untrusted URL rejected with 400.
	resp, err = client.Post(baseURL+"/v1/update", "application/json", bytes.NewBufferString(`{"manifestUrl":"https://evil.example/beta.json","dryRun":true}`))
	if err != nil {
		t.Fatalf("POST /v1/update (untrusted): %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("untrusted manifest URL status = %d, want 400", resp.StatusCode)
	}

	// Tampered Ed25519 signature rejected with 400.
	resp, err = client.Post(baseURL+"/v1/update", "application/json", bytes.NewBufferString(`{"channel":"beta","dryRun":true}`))
	if err != nil {
		t.Fatalf("POST /v1/update (tampered): %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("tampered manifest status = %d, want 400", resp.StatusCode)
	}
}

func TestHostUpdateDrainTimeoutAbortsWithoutRestart(t *testing.T) {
	origBuildVersion := BuildVersion
	BuildVersion = "26.12.14-beta.1"
	t.Cleanup(func() { BuildVersion = origBuildVersion })

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubHex := hex.EncodeToString(pub)
	fakeBin := []byte("#!/bin/sh\necho 'vorteo-worker 26.12.15-beta.99'\n")
	binSum := sha256.Sum256(fakeBin)
	plat := runtime.GOOS + "/" + runtime.GOARCH

	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/bin":
			_, _ = w.Write(fakeBin)
		case "/beta.json":
			sm, _ := updater.SignManifest(updater.ManifestPayload{
				Channel:     "beta",
				Version:     "26.12.15-beta.99",
				WireVersion: 1,
				PublishedAt: time.Now().Unix(),
				Artifacts: map[string]updater.Artifact{
					plat: {URL: srvURL + "/bin", SHA256: hex.EncodeToString(binSum[:]), Size: int64(len(fakeBin))},
				},
			}, priv)
			_ = json.NewEncoder(w).Encode(sm)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	d, client, baseURL, cleanup := startUpdateTestDaemon(
		t, "", protocol.ProfileFullUser,
		func(c *identity.Config) {
			c.UpdatePublicKey = pubHex
			c.UpdateManifestURL = srvURL + "/beta.json"
		},
		[]protocol.Capability{protocol.CapExec, protocol.CapTelemetry, protocol.CapDrain, protocol.CapSelfUpdate},
	)
	defer cleanup()

	oldBin := filepath.Join(d.Store.Root, "releases", "26.12.14-beta.1", "vorteo-worker")
	if err := os.MkdirAll(filepath.Dir(oldBin), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(oldBin, []byte("old"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(oldBin, d.Store.Path("current")); err != nil {
		t.Fatal(err)
	}

	var confirmCalled atomic.Int32
	d.updater.httpClient = srv.Client()
	d.updater.skipExecCheck = true
	d.updater.serviceRegFn = func() bool { return true }
	d.updater.drainTimeout = 350 * time.Millisecond
	d.updater.launchConfirmFn = func(_, _, _ string) error {
		confirmCalled.Add(1)
		return nil
	}

	// Start a long-running job so active count stays 1 past drainTimeout.
	execBody := `{"command":"sleep 5","cwd":"` + d.Store.Root + `"}`
	execResp, err := client.Post(baseURL+"/v1/exec/start", "application/json", bytes.NewBufferString(execBody))
	if err != nil {
		t.Fatalf("start job: %v", err)
	}
	var started struct {
		JobID string `json:"jobId"`
	}
	_ = json.NewDecoder(execResp.Body).Decode(&started)
	execResp.Body.Close()
	if execResp.StatusCode != http.StatusOK && execResp.StatusCode != http.StatusAccepted {
		t.Fatalf("exec/start status = %d", execResp.StatusCode)
	}
	// Wait until job is active.
	for i := 0; i < 40 && d.Scheduler.ActiveCount() == 0; i++ {
		time.Sleep(25 * time.Millisecond)
	}
	if d.Scheduler.ActiveCount() == 0 {
		t.Fatal("expected active job before triggering update")
	}

	// Also mark Host remote draining=true to verify update drain cleanup does NOT undo it.
	d.Scheduler.SetDraining(true)

	resp, err := client.Post(baseURL+"/v1/update", "application/json", bytes.NewBufferString(`{"channel":"beta"}`))
	if err != nil {
		t.Fatalf("POST /v1/update: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("POST /v1/update status = %d, want 202", resp.StatusCode)
	}

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		st, _ := d.updater.snapshot()
		if st == "failed" {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	st, lastErr := d.updater.snapshot()
	if st != "failed" || !strings.Contains(lastErr, "drain timed out with 1 active jobs") {
		t.Fatalf("got state=%q err=%q, want failed with drain timeout message", st, lastErr)
	}
	if confirmCalled.Load() != 0 {
		t.Fatalf("detached confirm must NOT be launched after drain timeout, got %d", confirmCalled.Load())
	}
	curTarget, _ := os.Readlink(d.Store.Path("current"))
	if curTarget != oldBin {
		t.Fatalf("current symlink changed on drain timeout: %q != %q", curTarget, oldBin)
	}
	if !d.Scheduler.PressureStatus().Draining {
		t.Fatal("Host remote draining=true was cleared by update drain cleanup")
	}
	// Cancel sleep job for fast teardown.
	cancelResp, _ := client.Post(baseURL+"/v1/exec/cancel", "application/json", bytes.NewBufferString(`{"jobId":"`+started.JobID+`"}`))
	if cancelResp != nil {
		cancelResp.Body.Close()
	}
}

func TestDetachedUpdateConfirmLiveProbeAndRollback(t *testing.T) {
	origBuildVersion := BuildVersion
	t.Cleanup(func() { BuildVersion = origBuildVersion })

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubHex := hex.EncodeToString(pub)
	fakeBin := []byte("#!/bin/sh\necho 'vorteo-worker 26.12.15-beta.99'\n")
	binSum := sha256.Sum256(fakeBin)
	plat := runtime.GOOS + "/" + runtime.GOARCH

	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/bin":
			_, _ = w.Write(fakeBin)
		case "/beta.json":
			sm, _ := updater.SignManifest(updater.ManifestPayload{
				Channel:     "beta",
				Version:     "26.12.15-beta.99",
				WireVersion: 1,
				PublishedAt: 1797300000,
				Artifacts: map[string]updater.Artifact{
					plat: {URL: srvURL + "/bin", SHA256: hex.EncodeToString(binSum[:]), Size: int64(len(fakeBin))},
				},
			}, priv)
			_ = json.NewEncoder(w).Encode(sm)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	// --- Case A: Successful apply verified by REAL ProbeLiveDaemonVersion over control.sock + mTLS /v1/health ---
	BuildVersion = "26.12.14-beta.1"
	d, client, baseURL, cleanup := startUpdateTestDaemon(
		t, "", protocol.ProfileFullUser,
		func(c *identity.Config) {
			c.UpdatePublicKey = pubHex
			c.UpdateManifestURL = srvURL + "/beta.json"
		},
		[]protocol.Capability{protocol.CapTelemetry, protocol.CapDrain},
	)
	defer cleanup()

	oldBin := filepath.Join(d.Store.Root, "releases", "26.12.14-beta.1", "vorteo-worker")
	if err := os.MkdirAll(filepath.Dir(oldBin), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(oldBin, []byte("old"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(oldBin, d.Store.Path("current")); err != nil {
		t.Fatal(err)
	}

	confirmDone := make(chan error, 1)
	var mu sync.Mutex
	d.updater.httpClient = srv.Client()
	d.updater.skipExecCheck = true
	d.updater.serviceRegFn = func() bool { return true }
	d.updater.drainTimeout = 2 * time.Second
	d.updater.rollbackTTL = 3 * time.Second
	d.updater.watchdogGrace = 10 * time.Second
	d.updater.cleanupFn = func(_, _ string) {}
	d.updater.launchConfirmFn = func(_ string, stDir, _ string) error {
		go func() {
			err := RunDetachedUpdateConfirm(context.Background(), stDir, &ConfirmHooks{
				RestartFn: func() (bool, error) {
					// Simulate new daemon process booting into target version and reconciling on boot.
					mu.Lock()
					BuildVersion = "26.12.15-beta.99"
					mu.Unlock()
					go d.reconcilePendingUpdateOnBoot(context.Background())
					return true, nil
				},
				CleanupFn:     func(_, _ string) {},
				PollEvery:     50 * time.Millisecond,
				ReconcileWait: 2 * time.Second,
			})
			confirmDone <- err
		}()
		return nil
	}

	// SF3: Verify /local/update-report endpoint is removed (must return 404).
	localClient := unixHTTPClient(LocalControlSocketPath(d.Store.Root))
	if rResp, rErr := localClient.Post("http://unix/local/update-report", "application/json", bytes.NewBufferString(`{"outcome":"applied"}`)); rErr == nil {
		rResp.Body.Close()
		if rResp.StatusCode != http.StatusNotFound {
			t.Fatalf("POST /local/update-report status = %d, want 404 (removed)", rResp.StatusCode)
		}
	}

	// Dry-run returns 200 update_available.
	resp, err := client.Post(baseURL+"/v1/update", "application/json", bytes.NewBufferString(`{"channel":"beta","dryRun":true}`))
	if err != nil {
		t.Fatalf("dry-run POST: %v", err)
	}
	var dryRes protocol.UpdateResponse
	_ = json.NewDecoder(resp.Body).Decode(&dryRes)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || dryRes.Status != "update_available" {
		t.Fatalf("unexpected dry-run (%d): %+v", resp.StatusCode, dryRes)
	}

	// Apply triggers detached confirm, which verifies live control.sock + mTLS /v1/health at 26.12.15-beta.99.
	resp, err = client.Post(baseURL+"/v1/update", "application/json", bytes.NewBufferString(`{"channel":"beta"}`))
	if err != nil {
		t.Fatalf("apply POST: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("apply status = %d, want 202", resp.StatusCode)
	}

	select {
	case err := <-confirmDone:
		if err != nil {
			t.Fatalf("RunDetachedUpdateConfirm failed: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for detached confirm")
	}

	if st, lastErr := d.updater.snapshot(); st != "applied" || lastErr != "" {
		t.Fatalf("post-confirm update state = %q (err=%q), want applied", st, lastErr)
	}
	lastUpd, err := updater.LoadLastUpdate(d.Store.Root)
	if err != nil || lastUpd.RolledBack || lastUpd.NewPublishedAt != 1797300000 {
		t.Fatalf("unexpected last-update.json: %+v (err=%v)", lastUpd, err)
	}

	// --- Case B: Target binary never serves target version -> real rollback restores current symlink + reports rolled_back ---
	BuildVersion = "26.12.14-beta.1"
	d2, client2, baseURL2, cleanup2 := startUpdateTestDaemon(
		t, "", protocol.ProfileFullUser,
		func(c *identity.Config) {
			c.UpdatePublicKey = pubHex
			c.UpdateManifestURL = srvURL + "/beta.json"
		},
		[]protocol.Capability{protocol.CapTelemetry, protocol.CapSelfUpdate},
	)
	defer cleanup2()

	oldBin2 := filepath.Join(d2.Store.Root, "releases", "26.12.14-beta.1", "vorteo-worker")
	if err := os.MkdirAll(filepath.Dir(oldBin2), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(oldBin2, []byte("old2"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(oldBin2, d2.Store.Path("current")); err != nil {
		t.Fatal(err)
	}

	rbDone := make(chan error, 1)
	var restarts atomic.Int32
	d2.updater.httpClient = srv.Client()
	d2.updater.skipExecCheck = true
	d2.updater.serviceRegFn = func() bool { return true }
	d2.updater.drainTimeout = 2 * time.Second
	d2.updater.rollbackTTL = 1 * time.Second
	d2.updater.watchdogGrace = 10 * time.Second
	d2.updater.cleanupFn = func(_, _ string) {}
	d2.updater.launchConfirmFn = func(_ string, stDir, _ string) error {
		go func() {
			err := RunDetachedUpdateConfirm(context.Background(), stDir, &ConfirmHooks{
				RestartFn: func() (bool, error) {
					n := restarts.Add(1)
					// First restart leaves version stuck at old version (simulating bad boot);
					// second restart brings old version back and triggers boot reconciliation.
					if n >= 2 {
						go d2.reconcilePendingUpdateOnBoot(context.Background())
					}
					return true, nil
				},
				CleanupFn:     func(_, _ string) {},
				PollEvery:     50 * time.Millisecond,
				RollbackWait:  2 * time.Second,
				ReconcileWait: 2 * time.Second,
			})
			rbDone <- err
		}()
		return nil
	}

	resp, err = client2.Post(baseURL2+"/v1/update", "application/json", bytes.NewBufferString(`{"channel":"beta"}`))
	if err != nil {
		t.Fatalf("rollback apply POST: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("rollback apply status = %d, want 202", resp.StatusCode)
	}

	select {
	case err := <-rbDone:
		if err == nil {
			t.Fatal("expected RunDetachedUpdateConfirm to return error and roll back")
		}
	case <-time.After(6 * time.Second):
		t.Fatal("timed out waiting for detached rollback")
	}

	if restarts.Load() < 2 {
		t.Fatalf("expected >=2 restarts (apply + rollback), got %d", restarts.Load())
	}
	if st, _ := d2.updater.snapshot(); st != "rolled_back" {
		t.Fatalf("post-rollback update state = %q, want rolled_back", st)
	}
	targetAfterRollback, err := os.Readlink(d2.Store.Path("current"))
	if err != nil || targetAfterRollback != oldBin2 {
		t.Fatalf("current symlink after rollback = %q (err=%v), want %q", targetAfterRollback, err, oldBin2)
	}
	lastUpd2, err := updater.LoadLastUpdate(d2.Store.Root)
	if err != nil || !lastUpd2.RolledBack {
		t.Fatalf("expected last-update.json RolledBack=true, got %+v (err=%v)", lastUpd2, err)
	}

	// N8: Immediate retry of the same recently rolled-back version must be refused with HTTP 409.
	resp, err = client2.Post(baseURL2+"/v1/update", "application/json", bytes.NewBufferString(`{"channel":"beta"}`))
	if err != nil {
		t.Fatalf("backoff retry POST: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("immediate retry after rollback status = %d, want 409", resp.StatusCode)
	}
}

func TestUpdateDrainRejectsNewJobsAndStaysClosedUntilRestart(t *testing.T) {
	origBuildVersion := BuildVersion
	BuildVersion = "26.12.14-beta.1"
	t.Cleanup(func() { BuildVersion = origBuildVersion })

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubHex := hex.EncodeToString(pub)
	fakeBin := []byte("#!/bin/sh\necho 'vorteo-worker 26.12.15-beta.99'\n")
	binSum := sha256.Sum256(fakeBin)
	plat := runtime.GOOS + "/" + runtime.GOARCH

	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/bin":
			_, _ = w.Write(fakeBin)
		case "/beta.json":
			sm, _ := updater.SignManifest(updater.ManifestPayload{
				Channel:     "beta",
				Version:     "26.12.15-beta.99",
				WireVersion: 1,
				PublishedAt: time.Now().Unix(),
				Artifacts: map[string]updater.Artifact{
					plat: {URL: srvURL + "/bin", SHA256: hex.EncodeToString(binSum[:]), Size: int64(len(fakeBin))},
				},
			}, priv)
			_ = json.NewEncoder(w).Encode(sm)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	d, client, baseURL, cleanup := startUpdateTestDaemon(
		t, "", protocol.ProfileFullUser,
		func(c *identity.Config) {
			c.UpdatePublicKey = pubHex
			c.UpdateManifestURL = srvURL + "/beta.json"
		},
		[]protocol.Capability{protocol.CapExec, protocol.CapTelemetry, protocol.CapSelfUpdate},
	)
	defer cleanup()

	oldBin := filepath.Join(d.Store.Root, "releases", "26.12.14-beta.1", "vorteo-worker")
	if err := os.MkdirAll(filepath.Dir(oldBin), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(oldBin, []byte("old"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(oldBin, d.Store.Path("current")); err != nil {
		t.Fatal(err)
	}

	// Simulate a dead/killed confirm helper: launchConfirmFn returns nil without restarting!
	// This tests BOTH BL1 (updateDraining stays true after launchConfirmFn returns) AND SF1
	// (watchdog recovers current symlink, clears marker, and restores admission after deadline+grace).
	helperLaunched := make(chan struct{}, 1)
	d.updater.httpClient = srv.Client()
	d.updater.skipExecCheck = true
	d.updater.serviceRegFn = func() bool { return true }
	d.updater.drainTimeout = 2 * time.Second
	d.updater.rollbackTTL = 1 * time.Second
	d.updater.watchdogGrace = 350 * time.Millisecond
	d.updater.cleanupFn = func(_, _ string) {}
	d.updater.launchConfirmFn = func(_, _, _ string) error {
		helperLaunched <- struct{}{}
		return nil
	}

	resp, err := client.Post(baseURL+"/v1/update", "application/json", bytes.NewBufferString(`{"channel":"beta"}`))
	if err != nil {
		t.Fatalf("POST /v1/update: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("POST /v1/update status = %d, want 202", resp.StatusCode)
	}

	select {
	case <-helperLaunched:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for helper launch")
	}
	// Give applySignedUpdateAsync time to return and run its defers.
	time.Sleep(80 * time.Millisecond)

	// BL1: updateDraining MUST still be true (never released before restart), /v1/status must report
	// draining=true, and new job submissions must be rejected!
	if !d.Scheduler.IsUpdateDraining() {
		t.Fatal("BL1 violated: updateDraining was released after launchConfirmFn returned")
	}
	stResp, err := client.Get(baseURL + "/v1/status")
	if err != nil {
		t.Fatalf("GET /v1/status: %v", err)
	}
	var stInfo protocol.NodeInfo
	_ = json.NewDecoder(stResp.Body).Decode(&stInfo)
	stResp.Body.Close()
	if !stInfo.Draining {
		t.Fatal("BL1: /v1/status must report draining=true while updateDraining is active")
	}
	execResp, err := client.Post(baseURL+"/v1/exec/start", "application/json", bytes.NewBufferString(`{"command":"echo should-reject","cwd":"`+d.Store.Root+`"}`))
	if err != nil {
		t.Fatalf("POST /v1/exec/start during drain: %v", err)
	}
	execResp.Body.Close()
	if execResp.StatusCode == http.StatusOK || execResp.StatusCode == http.StatusAccepted {
		t.Fatalf("BL1: job submission during update drain must be rejected, got HTTP %d", execResp.StatusCode)
	}

	// SF1: Wait for daemon-side watchdog to recover after rollbackTTL + watchdogGrace.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		st, _ := d.updater.snapshot()
		if st == "rolled_back" {
			break
		}
		time.Sleep(40 * time.Millisecond)
	}
	st, lastErr := d.updater.snapshot()
	if st != "rolled_back" || !strings.Contains(lastErr, "did not restart daemon") {
		t.Fatalf("SF1 watchdog state=%q err=%q, want rolled_back from dead helper", st, lastErr)
	}
	if d.Scheduler.IsUpdateDraining() {
		t.Fatal("SF1 watchdog did not release updateDraining after recovery")
	}
	curTarget, _ := os.Readlink(d.Store.Path("current"))
	if curTarget != oldBin {
		t.Fatalf("SF1 watchdog did not restore current: got %q want %q", curTarget, oldBin)
	}
	if _, err := updater.LoadPendingTransition(d.Store.Root); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("SF1 watchdog did not clear pending-update.json: err=%v", err)
	}
}

func TestStalePendingUpdateMarkerIgnoredWithoutRestart(t *testing.T) {
	tmp, err := os.MkdirTemp("/tmp", "vn-stale-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(tmp) })

	stateDir := filepath.Join(tmp, "st")
	store, err := identity.Init(stateDir, identity.Config{
		Name:       "stale-test",
		Profile:    protocol.ProfileFullUser,
		AuditMode:  protocol.AuditModeBuffered,
		ListenAddr: "none",
	})
	if err != nil {
		t.Fatal(err)
	}
	v1Bin := filepath.Join(stateDir, "releases", "26.12.14-beta.1", "vorteo-worker")
	v2Bin := filepath.Join(stateDir, "releases", "26.12.15-beta.2", "vorteo-worker")
	v3Bin := filepath.Join(stateDir, "releases", "26.12.15-beta.3", "vorteo-worker")
	for _, p := range []string{v1Bin, v2Bin, v3Bin} {
		_ = os.MkdirAll(filepath.Dir(p), 0755)
		_ = os.WriteFile(p, []byte("bin"), 0755)
	}
	// Operator manually installed v3, leaving behind a stale marker for v1 -> v2.
	if err := updater.AtomicSymlink(v3Bin, store.Path("current")); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name string
		pt   updater.PendingTransition
	}{
		{
			name: "current-moved-to-v3",
			pt: updater.PendingTransition{
				AttemptID:       "upd-stale-1",
				PreviousTarget:  v1Bin,
				PreviousVersion: "26.12.14-beta.1",
				TargetTarget:    v2Bin,
				TargetVersion:   "26.12.15-beta.2",
				StartedAt:       time.Now().Unix(),
				DeadlineAt:      time.Now().Add(time.Minute).Unix(),
			},
		},
		{
			name: "expired-deadline",
			pt: updater.PendingTransition{
				AttemptID:       "upd-stale-2",
				PreviousTarget:  v1Bin,
				PreviousVersion: "26.12.14-beta.1",
				TargetTarget:    v3Bin,
				TargetVersion:   "26.12.15-beta.3",
				StartedAt:       time.Now().Add(-10 * time.Minute).Unix(),
				DeadlineAt:      time.Now().Add(-5 * time.Minute).Unix(),
			},
		},
		{
			name: "path-outside-releases",
			pt: updater.PendingTransition{
				AttemptID:       "upd-stale-3",
				PreviousTarget:  "/tmp/evil-bin",
				PreviousVersion: "26.12.14-beta.1",
				TargetTarget:    v3Bin,
				TargetVersion:   "26.12.15-beta.3",
				StartedAt:       time.Now().Unix(),
				DeadlineAt:      time.Now().Add(time.Minute).Unix(),
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := updater.SavePendingTransition(stateDir, tc.pt); err != nil {
				t.Fatal(err)
			}
			var restarts atomic.Int32
			err := RunDetachedUpdateConfirm(context.Background(), stateDir, &ConfirmHooks{
				RestartFn: func() (bool, error) {
					restarts.Add(1)
					return true, nil
				},
				CleanupFn: func(_, _ string) {},
			})
			if err != nil {
				t.Fatalf("expected nil on stale marker, got %v", err)
			}
			if restarts.Load() != 0 {
				t.Fatalf("SF2 violated: stale marker triggered %d restarts", restarts.Load())
			}
			cur, _ := os.Readlink(store.Path("current"))
			if cur != v3Bin {
				t.Fatalf("SF2 violated: stale marker altered current symlink to %q", cur)
			}
			if _, err := updater.LoadPendingTransition(stateDir); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("SF2: stale marker was not cleared (err=%v)", err)
			}
		})
	}
}

func TestFailedRollbackDoesNotReportRolledBackAndLinuxRefused(t *testing.T) {
	tmp, err := os.MkdirTemp("/tmp", "vn-sf6-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(tmp) })

	stateDir := filepath.Join(tmp, "st")
	store, err := identity.Init(stateDir, identity.Config{
		Name:          "sf6-test",
		Profile:       protocol.ProfileFullUser,
		AuditMode:     protocol.AuditModeBuffered,
		ListenAddr:    "none",
		UpdateChannel: "", // Also exercises N5: empty channel defaults to beta
	})
	if err != nil {
		t.Fatal(err)
	}
	d, err := New(store)
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	// N5: Empty UpdateChannel defaults to beta and rejects remote stable override.
	if _, _, err := d.resolveManifestURL(context.Background(), protocol.UpdateRequest{Channel: "stable"}, true); err == nil {
		t.Fatal("N5: expected remote stable channel override to fail when cfg.UpdateChannel is empty")
	}
	// Linux remote self-update refusal.
	if err := d.verifySelfUpdateRuntimeForOS("linux"); err == nil || !strings.Contains(err.Error(), "not yet supported on linux") {
		t.Fatalf("expected Linux self-update refusal, got %v", err)
	}

	// SF6: If previous version fails health probe after rollback, last-update.json must record RolledBack=false.
	v1Bin := filepath.Join(stateDir, "releases", "26.12.14-beta.1", "vorteo-worker")
	v2Bin := filepath.Join(stateDir, "releases", "26.12.15-beta.2", "vorteo-worker")
	for _, p := range []string{v1Bin, v2Bin} {
		_ = os.MkdirAll(filepath.Dir(p), 0755)
		_ = os.WriteFile(p, []byte("bin"), 0755)
	}
	_ = updater.AtomicSymlink(v2Bin, store.Path("current"))
	_ = updater.SavePendingTransition(stateDir, updater.PendingTransition{
		AttemptID:       "upd-sf6",
		PreviousTarget:  v1Bin,
		PreviousVersion: "26.12.14-beta.1",
		TargetTarget:    v2Bin,
		TargetVersion:   "26.12.15-beta.2",
		StartedAt:       time.Now().Unix(),
		DeadlineAt:      time.Now().Add(2 * time.Second).Unix(),
	})

	err = RunDetachedUpdateConfirm(context.Background(), stateDir, &ConfirmHooks{
		RestartFn: func() (bool, error) { return true, nil },
		ProbeFn: func(_ context.Context, _ *identity.Store, _ string) error {
			return errors.New("daemon unreachable")
		},
		CleanupFn:    func(_, _ string) {},
		PollEvery:    50 * time.Millisecond,
		RollbackWait: 250 * time.Millisecond,
	})
	if err == nil || !strings.Contains(err.Error(), "rollback failed") {
		t.Fatalf("SF6: expected rollback failure error, got %v", err)
	}
	last, loadErr := updater.LoadLastUpdate(stateDir)
	if loadErr != nil {
		t.Fatalf("LoadLastUpdate: %v", loadErr)
	}
	if last.RolledBack {
		t.Fatalf("SF6 violated: RolledBack=true persisted when previous version never recovered: %+v", last)
	}
}

func countTerminalUpdateAudits(t *testing.T, d *NodeDaemon) (applied int, failed int) {
	t.Helper()
	recs, err := d.Audit.ReadRange(0, 1000)
	if err != nil {
		t.Fatalf("Audit.ReadRange: %v", err)
	}
	for _, r := range recs {
		switch r.Record.Event.Action {
		case "update.applied":
			applied++
		case "update.failed":
			failed++
		}
	}
	return applied, failed
}

func TestS1WatchdogRecoversWhenHelperClearsMarkerWithoutRestart(t *testing.T) {
	origBuildVersion := BuildVersion
	BuildVersion = "26.12.14-beta.1"
	t.Cleanup(func() { BuildVersion = origBuildVersion })

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubHex := hex.EncodeToString(pub)
	fakeBin := []byte("#!/bin/sh\necho 'vorteo-worker 26.12.15-beta.99'\n")
	binSum := sha256.Sum256(fakeBin)
	plat := runtime.GOOS + "/" + runtime.GOARCH

	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/bin":
			_, _ = w.Write(fakeBin)
		case "/beta.json":
			sm, _ := updater.SignManifest(updater.ManifestPayload{
				Channel:     "beta",
				Version:     "26.12.15-beta.99",
				WireVersion: 1,
				PublishedAt: time.Now().Unix(),
				Artifacts: map[string]updater.Artifact{
					plat: {URL: srvURL + "/bin", SHA256: hex.EncodeToString(binSum[:]), Size: int64(len(fakeBin))},
				},
			}, priv)
			_ = json.NewEncoder(w).Encode(sm)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	d, client, baseURL, cleanup := startUpdateTestDaemon(
		t, "", protocol.ProfileFullUser,
		func(c *identity.Config) {
			c.UpdatePublicKey = pubHex
			c.UpdateManifestURL = srvURL + "/beta.json"
		},
		[]protocol.Capability{protocol.CapExec, protocol.CapTelemetry, protocol.CapSelfUpdate},
	)
	defer cleanup()

	oldBin := filepath.Join(d.Store.Root, "releases", "26.12.14-beta.1", "vorteo-worker")
	_ = os.MkdirAll(filepath.Dir(oldBin), 0755)
	_ = os.WriteFile(oldBin, []byte("old"), 0755)
	_ = os.Symlink(oldBin, d.Store.Path("current"))

	// Helper runs real RunDetachedUpdateConfirm whose RestartFn fails twice: helper clears
	// pending-update.json and writes last-update.json (RolledBack=false), leaving old daemon alive!
	helperDone := make(chan error, 1)
	d.updater.httpClient = srv.Client()
	d.updater.skipExecCheck = true
	d.updater.serviceRegFn = func() bool { return true }
	d.updater.drainTimeout = 2 * time.Second
	d.updater.rollbackTTL = 1 * time.Second
	d.updater.watchdogGrace = 300 * time.Millisecond
	d.updater.cleanupFn = func(_, _ string) {}
	d.updater.launchConfirmFn = func(_, stDir, _ string) error {
		go func() {
			helperDone <- RunDetachedUpdateConfirm(context.Background(), stDir, &ConfirmHooks{
				RestartFn: func() (bool, error) {
					return true, errors.New("simulated kickstart failure")
				},
				CleanupFn:    func(_, _ string) {},
				PollEvery:    50 * time.Millisecond,
				RollbackWait: 200 * time.Millisecond,
			})
		}()
		return nil
	}

	resp, err := client.Post(baseURL+"/v1/update", "application/json", bytes.NewBufferString(`{"channel":"beta"}`))
	if err != nil {
		t.Fatalf("POST /v1/update: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("status = %d, want 202", resp.StatusCode)
	}
	if hErr := <-helperDone; hErr == nil {
		t.Fatal("expected helper error on double kickstart failure")
	}

	// Wait for S1 watchdog to recover even though pending-update.json was already cleared!
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		if !d.Scheduler.IsUpdateDraining() {
			break
		}
		time.Sleep(40 * time.Millisecond)
	}
	if d.Scheduler.IsUpdateDraining() {
		t.Fatal("S1 violated: daemon stayed updateDraining after helper cleared marker without restarting")
	}
	st, lastErr := d.updater.snapshot()
	if st != "failed" || !strings.Contains(lastErr, "simulated kickstart failure") {
		t.Fatalf("S1: got state=%q err=%q, want failed with kickstart error", st, lastErr)
	}
	cur, _ := os.Readlink(d.Store.Path("current"))
	if cur != oldBin {
		t.Fatalf("S1: current=%q, want %q", cur, oldBin)
	}
	// Admission is fully restored.
	execResp, err := client.Post(baseURL+"/v1/exec/start", "application/json", bytes.NewBufferString(`{"command":"echo ok","cwd":"`+d.Store.Root+`"}`))
	if err != nil {
		t.Fatalf("POST /v1/exec/start after S1 recovery: %v", err)
	}
	execResp.Body.Close()
	if execResp.StatusCode != http.StatusOK {
		t.Fatalf("S1: exec after recovery status = %d, want 200", execResp.StatusCode)
	}
	// Exactly one terminal update.failed audit event for the attempt.
	applied, failed := countTerminalUpdateAudits(t, d)
	if applied != 0 || failed != 1 {
		t.Fatalf("S1 audit count: applied=%d failed=%d, want 0/1", applied, failed)
	}
	// N1: Failed rollback (RolledBack=false, Error!="") still triggers 409 backoff, even with future timestamp.
	lastUpd, _ := updater.LoadLastUpdate(d.Store.Root)
	lastUpd.Timestamp = time.Now().Add(24 * time.Hour).Unix()
	_ = updater.PersistPendingUpdate(d.Store.Root, lastUpd)
	retryResp, err := client.Post(baseURL+"/v1/update", "application/json", bytes.NewBufferString(`{"channel":"beta"}`))
	if err != nil {
		t.Fatalf("N1 retry POST: %v", err)
	}
	retryResp.Body.Close()
	if retryResp.StatusCode != http.StatusConflict {
		t.Fatalf("N1: failed rollback with future timestamp retry status = %d, want 409", retryResp.StatusCode)
	}
}

func TestS2HelperLockBlocksWatchdogAndLateHelperStandsDown(t *testing.T) {
	origBuildVersion := BuildVersion
	BuildVersion = "26.12.14-beta.1"
	t.Cleanup(func() { BuildVersion = origBuildVersion })

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubHex := hex.EncodeToString(pub)
	fakeBin := []byte("#!/bin/sh\necho 'vorteo-worker 26.12.15-beta.99'\n")
	binSum := sha256.Sum256(fakeBin)
	plat := runtime.GOOS + "/" + runtime.GOARCH

	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/bin":
			_, _ = w.Write(fakeBin)
		case "/beta.json":
			sm, _ := updater.SignManifest(updater.ManifestPayload{
				Channel:     "beta",
				Version:     "26.12.15-beta.99",
				WireVersion: 1,
				PublishedAt: time.Now().Unix(),
				Artifacts: map[string]updater.Artifact{
					plat: {URL: srvURL + "/bin", SHA256: hex.EncodeToString(binSum[:]), Size: int64(len(fakeBin))},
				},
			}, priv)
			_ = json.NewEncoder(w).Encode(sm)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	d, client, baseURL, cleanup := startUpdateTestDaemon(
		t, "", protocol.ProfileFullUser,
		func(c *identity.Config) {
			c.UpdatePublicKey = pubHex
			c.UpdateManifestURL = srvURL + "/beta.json"
		},
		[]protocol.Capability{protocol.CapExec, protocol.CapTelemetry, protocol.CapSelfUpdate},
	)
	defer cleanup()

	oldBin := filepath.Join(d.Store.Root, "releases", "26.12.14-beta.1", "vorteo-worker")
	_ = os.MkdirAll(filepath.Dir(oldBin), 0755)
	_ = os.WriteFile(oldBin, []byte("old"), 0755)
	_ = os.Symlink(oldBin, d.Store.Path("current"))

	// Delay the helper until AFTER DeadlineAt + watchdogGrace:
	// 1. Watchdog fires at DeadlineAt+grace, recovers cleanly, and restores admission.
	// 2. Late helper starts AFTER DeadlineAt -> refuses to kickstart (0 restarts!) and stands down!
	var lateRestarts atomic.Int32
	lateHelperDone := make(chan error, 1)
	d.updater.httpClient = srv.Client()
	d.updater.skipExecCheck = true
	d.updater.serviceRegFn = func() bool { return true }
	d.updater.drainTimeout = 2 * time.Second
	d.updater.rollbackTTL = 1 * time.Second
	d.updater.watchdogGrace = 250 * time.Millisecond
	d.updater.cleanupFn = func(_, _ string) {}
	d.updater.launchConfirmFn = func(_, stDir, _ string) error {
		go func() {
			time.Sleep(1600 * time.Millisecond)
			lateHelperDone <- RunDetachedUpdateConfirm(context.Background(), stDir, &ConfirmHooks{
				RestartFn: func() (bool, error) {
					lateRestarts.Add(1)
					return true, nil
				},
				CleanupFn: func(_, _ string) {},
			})
		}()
		return nil
	}

	resp, err := client.Post(baseURL+"/v1/update", "application/json", bytes.NewBufferString(`{"channel":"beta"}`))
	if err != nil {
		t.Fatalf("POST /v1/update: %v", err)
	}
	resp.Body.Close()

	if err := <-lateHelperDone; err != nil {
		t.Fatalf("late helper returned error: %v", err)
	}
	if lateRestarts.Load() != 0 {
		t.Fatalf("S2 violated: late helper called RestartFn %d times past DeadlineAt", lateRestarts.Load())
	}
	if d.Scheduler.IsUpdateDraining() {
		t.Fatal("S2: updateDraining still set after watchdog recovery")
	}
	applied, failed := countTerminalUpdateAudits(t, d)
	if applied != 0 || failed != 1 {
		t.Fatalf("S2 audit count: applied=%d failed=%d, want 0/1", applied, failed)
	}
}

func TestS3MutualExclusionBetweenBootConfirmAndHelperRollback(t *testing.T) {
	origBuildVersion := BuildVersion
	t.Cleanup(func() { BuildVersion = origBuildVersion })

	// --- Ordering A: Boot reconciliation claims "applied" first -> helper sees marker gone and stands down! ---
	BuildVersion = "26.12.15-beta.99"
	d1, _, _, cleanup1 := startUpdateTestDaemon(
		t, "", protocol.ProfileFullUser, nil,
		[]protocol.Capability{protocol.CapTelemetry},
	)
	defer cleanup1()

	v1Bin := filepath.Join(d1.Store.Root, "releases", "26.12.14-beta.1", "vorteo-worker")
	v2Bin := filepath.Join(d1.Store.Root, "releases", "26.12.15-beta.99", "vorteo-worker")
	for _, p := range []string{v1Bin, v2Bin} {
		_ = os.MkdirAll(filepath.Dir(p), 0755)
		_ = os.WriteFile(p, []byte("bin"), 0755)
	}
	_ = updater.AtomicSymlink(v2Bin, d1.Store.Path("current"))
	_ = updater.SavePendingTransition(d1.Store.Root, updater.PendingTransition{
		AttemptID:         "upd-s3-a",
		PreviousTarget:    v1Bin,
		PreviousVersion:   "26.12.14-beta.1",
		TargetTarget:      v2Bin,
		TargetVersion:     "26.12.15-beta.99",
		TargetPublishedAt: 1797300001,
		HostID:            "srv_test",
		Tenant:            "srv_test",
		StartedAt:         time.Now().Unix(),
		DeadlineAt:        time.Now().Add(2 * time.Second).Unix(),
	})

	// Helper starts, calls initial restart, probe fails right as boot reconciliation confirms v2!
	var helperRestartsA atomic.Int32
	helperErrA := RunDetachedUpdateConfirm(context.Background(), d1.Store.Root, &ConfirmHooks{
		RestartFn: func() (bool, error) {
			helperRestartsA.Add(1)
			return true, nil
		},
		ProbeFn: func(_ context.Context, _ *identity.Store, _ string) error {
			// While helper's probe fails, v2's boot reconciliation claims applied!
			d1.reconcilePendingUpdateOnBoot(context.Background())
			return errors.New("probe timed out right at deadline")
		},
		CleanupFn: func(_, _ string) {},
		PollEvery: 50 * time.Millisecond,
	})
	if helperErrA != nil {
		t.Fatalf("S3-A: expected helper to stand down cleanly after daemon won applied, got %v", helperErrA)
	}
	if helperRestartsA.Load() != 1 {
		t.Fatalf("S3-A violated: helper triggered rollback restart (%d total) after daemon confirmed applied", helperRestartsA.Load())
	}
	if cur, _ := os.Readlink(d1.Store.Path("current")); cur != v2Bin {
		t.Fatalf("S3-A violated: current=%q, want v2Bin %q", cur, v2Bin)
	}
	appliedA, failedA := countTerminalUpdateAudits(t, d1)
	if appliedA != 1 || failedA != 0 {
		t.Fatalf("S3-A audit count: applied=%d failed=%d, want 1/0", appliedA, failedA)
	}

	// --- Ordering B: Helper claims rollback first -> slow v2 boot reconciliation stands down, v1 writes 1 update.failed ---
	BuildVersion = "26.12.15-beta.99"
	d2, _, _, cleanup2 := startUpdateTestDaemon(
		t, "", protocol.ProfileFullUser, nil,
		[]protocol.Capability{protocol.CapTelemetry},
	)
	defer cleanup2()

	v1Bin2 := filepath.Join(d2.Store.Root, "releases", "26.12.14-beta.1", "vorteo-worker")
	v2Bin2 := filepath.Join(d2.Store.Root, "releases", "26.12.15-beta.99", "vorteo-worker")
	for _, p := range []string{v1Bin2, v2Bin2} {
		_ = os.MkdirAll(filepath.Dir(p), 0755)
		_ = os.WriteFile(p, []byte("bin"), 0755)
	}
	_ = updater.AtomicSymlink(v2Bin2, d2.Store.Path("current"))
	longErr := strings.Repeat("x", 900)
	_ = updater.SavePendingTransition(d2.Store.Root, updater.PendingTransition{
		AttemptID:       "upd-s3-b",
		PreviousTarget:  v1Bin2,
		PreviousVersion: "26.12.14-beta.1",
		TargetTarget:    v2Bin2,
		TargetVersion:   "26.12.15-beta.99",
		HostID:          "srv_test",
		Tenant:          "srv_test",
		StartedAt:       time.Now().Unix(),
		DeadlineAt:      time.Now().Add(2 * time.Second).Unix(),
	})

	// Helper claims rolling_back and swaps current->v1Bin2, then before rollback completes, slow v2
	// tries reconcilePendingUpdateOnBoot -> MUST stand down; then v1 boots and writes exactly 1 update.failed!
	var step atomic.Int32
	_ = RunDetachedUpdateConfirm(context.Background(), d2.Store.Root, &ConfirmHooks{
		RestartFn: func() (bool, error) {
			n := step.Add(1)
			if n == 2 {
				// Slow v2 tries to confirm right after helper claimed rolling_back: must stand down!
				d2.reconcilePendingUpdateOnBoot(context.Background())
				// Now v1 boots and reconciles the rollback cleanly.
				BuildVersion = "26.12.14-beta.1"
				d2.reconcilePendingUpdateOnBoot(context.Background())
			}
			return true, nil
		},
		ProbeFn: func(_ context.Context, _ *identity.Store, expected string) error {
			if expected == "26.12.14-beta.1" {
				return nil
			}
			return errors.New(longErr)
		},
		CleanupFn:     func(_, _ string) {},
		PollEvery:     50 * time.Millisecond,
		RollbackWait:  2 * time.Second,
		ReconcileWait: 1 * time.Second,
	})

	appliedB, failedB := countTerminalUpdateAudits(t, d2)
	if appliedB != 0 || failedB != 1 {
		t.Fatalf("S3-B audit count: applied=%d failed=%d, want 0/1", appliedB, failedB)
	}
	// N2: Verify audit error reason was capped at maxAuditReasonBytes (512).
	recs, _ := d2.Audit.ReadRange(0, 100)
	for _, r := range recs {
		if r.Record.Event.Action == "update.failed" && len(r.Record.Event.Reason) > maxAuditReasonBytes {
			t.Fatalf("N2 violated: audit reason length = %d > %d", len(r.Record.Event.Reason), maxAuditReasonBytes)
		}
	}
}

func TestSF1HelperFallbackPreservesMarkerForDaemonAuditAndSlowRollback(t *testing.T) {
	origBuildVersion := BuildVersion
	t.Cleanup(func() { BuildVersion = origBuildVersion })

	// Part A: Helper verifies target version, daemon reconcile is slower than reconcileWait ->
	// helper writes Outcome="applied" WITHOUT clearing pending-update.json; next boot consumes & audits once.
	BuildVersion = "26.12.15-beta.99"
	d1, _, _, cleanup1 := startUpdateTestDaemon(t, "", protocol.ProfileFullUser, nil, []protocol.Capability{protocol.CapTelemetry})
	defer cleanup1()

	v1 := filepath.Join(d1.Store.Root, "releases", "26.12.14-beta.1", "vorteo-worker")
	v2 := filepath.Join(d1.Store.Root, "releases", "26.12.15-beta.99", "vorteo-worker")
	for _, p := range []string{v1, v2} {
		_ = os.MkdirAll(filepath.Dir(p), 0755)
		_ = os.WriteFile(p, []byte("bin"), 0755)
	}
	_ = updater.AtomicSymlink(v2, d1.Store.Path("current"))
	_ = updater.SavePendingTransition(d1.Store.Root, updater.PendingTransition{
		AttemptID:         "upd-sf1-a",
		PreviousTarget:    v1,
		PreviousVersion:   "26.12.14-beta.1",
		TargetTarget:      v2,
		TargetVersion:     "26.12.15-beta.99",
		TargetPublishedAt: 1797300010,
		HostID:            "srv_test",
		Tenant:            "srv_test",
		StartedAt:         time.Now().Unix(),
		DeadlineAt:        time.Now().Add(2 * time.Second).Unix(),
	})

	if err := RunDetachedUpdateConfirm(context.Background(), d1.Store.Root, &ConfirmHooks{
		RestartFn:     func() (bool, error) { return true, nil },
		ProbeFn:       func(_ context.Context, _ *identity.Store, _ string) error { return nil },
		CleanupFn:     func(_, _ string) {},
		PollEvery:     30 * time.Millisecond,
		ReconcileWait: 100 * time.Millisecond,
	}); err != nil {
		t.Fatalf("SF1-A helper failed: %v", err)
	}
	// Marker MUST still exist with Outcome="applied" until daemon consumes it.
	ptAfter, err := updater.LoadPendingTransition(d1.Store.Root)
	if err != nil || ptAfter.Outcome != "applied" {
		t.Fatalf("SF1-A: expected pending marker Outcome=applied, got %+v err=%v", ptAfter, err)
	}
	d1.reconcilePendingUpdateOnBoot(context.Background())
	if _, err := updater.LoadPendingTransition(d1.Store.Root); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("SF1-A: daemon did not clear consumed marker: err=%v", err)
	}
	if st, _ := d1.updater.snapshot(); st != "applied" {
		t.Fatalf("SF1-A: updateState=%q, want applied", st)
	}
	if a, f := countTerminalUpdateAudits(t, d1); a != 1 || f != 0 {
		t.Fatalf("SF1-A audits: applied=%d failed=%d, want 1/0", a, f)
	}

	// Part B: Previous version is slower than rollbackWait -> helper marks Outcome="rollback_failed"
	// without clearing marker; when previous version boots later it emits 1 update.failed + rolled_back!
	BuildVersion = "26.12.14-beta.1"
	d2, _, _, cleanup2 := startUpdateTestDaemon(t, "", protocol.ProfileFullUser, nil, []protocol.Capability{protocol.CapTelemetry})
	defer cleanup2()

	v1b := filepath.Join(d2.Store.Root, "releases", "26.12.14-beta.1", "vorteo-worker")
	v2b := filepath.Join(d2.Store.Root, "releases", "26.12.15-beta.99", "vorteo-worker")
	for _, p := range []string{v1b, v2b} {
		_ = os.MkdirAll(filepath.Dir(p), 0755)
		_ = os.WriteFile(p, []byte("bin"), 0755)
	}
	_ = updater.AtomicSymlink(v2b, d2.Store.Path("current"))
	_ = updater.SavePendingTransition(d2.Store.Root, updater.PendingTransition{
		AttemptID:       "upd-sf1-b",
		PreviousTarget:  v1b,
		PreviousVersion: "26.12.14-beta.1",
		TargetTarget:    v2b,
		TargetVersion:   "26.12.15-beta.99",
		HostID:          "srv_test",
		Tenant:          "srv_test",
		StartedAt:       time.Now().Unix(),
		DeadlineAt:      time.Now().Add(2 * time.Second).Unix(),
	})

	_ = RunDetachedUpdateConfirm(context.Background(), d2.Store.Root, &ConfirmHooks{
		RestartFn: func() (bool, error) { return true, nil },
		ProbeFn: func(_ context.Context, _ *identity.Store, _ string) error {
			return errors.New("still starting slowly")
		},
		CleanupFn:    func(_, _ string) {},
		PollEvery:    30 * time.Millisecond,
		RollbackWait: 120 * time.Millisecond,
	})
	ptSlow, err := updater.LoadPendingTransition(d2.Store.Root)
	if err != nil || ptSlow.Outcome != "rollback_failed" {
		t.Fatalf("SF1-B: expected pending marker Outcome=rollback_failed, got %+v err=%v", ptSlow, err)
	}
	// Previous version now finishes slow boot and reconciles!
	d2.reconcilePendingUpdateOnBoot(context.Background())
	if st, _ := d2.updater.snapshot(); st != "rolled_back" {
		t.Fatalf("SF1-B: Host-visible updateState=%q, want rolled_back", st)
	}
	if last, err := updater.LoadLastUpdate(d2.Store.Root); err != nil || !last.RolledBack {
		t.Fatalf("SF1-B: expected last-update.json RolledBack=true, got %+v err=%v", last, err)
	}
	if a, f := countTerminalUpdateAudits(t, d2); a != 0 || f != 1 {
		t.Fatalf("SF1-B audits: applied=%d failed=%d, want 0/1", a, f)
	}

	// Part C (SF4): Previous daemon consumes marker first as RolledBack=true, then helper's
	// health probe fails -> helper MUST NOT overwrite last-update.json with RolledBack=false!
	BuildVersion = "26.12.14-beta.1"
	d3, _, _, cleanup3 := startUpdateTestDaemon(t, "", protocol.ProfileFullUser, nil, []protocol.Capability{protocol.CapTelemetry})
	defer cleanup3()

	v1c := filepath.Join(d3.Store.Root, "releases", "26.12.14-beta.1", "vorteo-worker")
	v2c := filepath.Join(d3.Store.Root, "releases", "26.12.15-beta.99", "vorteo-worker")
	for _, p := range []string{v1c, v2c} {
		_ = os.MkdirAll(filepath.Dir(p), 0755)
		_ = os.WriteFile(p, []byte("bin"), 0755)
	}
	_ = updater.AtomicSymlink(v2c, d3.Store.Path("current"))
	_ = updater.SavePendingTransition(d3.Store.Root, updater.PendingTransition{
		AttemptID:       "upd-sf4",
		PreviousTarget:  v1c,
		PreviousVersion: "26.12.14-beta.1",
		TargetTarget:    v2c,
		TargetVersion:   "26.12.15-beta.99",
		HostID:          "srv_test",
		Tenant:          "srv_test",
		StartedAt:       time.Now().Unix(),
		DeadlineAt:      time.Now().Add(2 * time.Second).Unix(),
	})
	var rbRestarts atomic.Int32
	_ = RunDetachedUpdateConfirm(context.Background(), d3.Store.Root, &ConfirmHooks{
		RestartFn: func() (bool, error) {
			if rbRestarts.Add(1) == 2 {
				// Previous daemon boots & consumes marker as RolledBack=true before helper probe times out!
				d3.reconcilePendingUpdateOnBoot(context.Background())
			}
			return true, nil
		},
		ProbeFn: func(_ context.Context, _ *identity.Store, _ string) error {
			return errors.New("helper probe timed out")
		},
		CleanupFn:    func(_, _ string) {},
		PollEvery:    30 * time.Millisecond,
		RollbackWait: 120 * time.Millisecond,
	})
	last3, err := updater.LoadLastUpdate(d3.Store.Root)
	if err != nil || !last3.RolledBack {
		t.Fatalf("SF4 violated: helper overwrote last-update.json after daemon consumed marker: %+v err=%v", last3, err)
	}
}

func TestSF2WatchdogLockCapPreventsForeverDrainOnStuckLockHolder(t *testing.T) {
	origBuildVersion := BuildVersion
	BuildVersion = "26.12.14-beta.1"
	t.Cleanup(func() { BuildVersion = origBuildVersion })

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubHex := hex.EncodeToString(pub)
	fakeBin := []byte("#!/bin/sh\necho 'vorteo-worker 26.12.15-beta.99'\n")
	binSum := sha256.Sum256(fakeBin)
	plat := runtime.GOOS + "/" + runtime.GOARCH

	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/bin":
			_, _ = w.Write(fakeBin)
		case "/beta.json":
			sm, _ := updater.SignManifest(updater.ManifestPayload{
				Channel:     "beta",
				Version:     "26.12.15-beta.99",
				WireVersion: 1,
				PublishedAt: time.Now().Unix(),
				Artifacts: map[string]updater.Artifact{
					plat: {URL: srvURL + "/bin", SHA256: hex.EncodeToString(binSum[:]), Size: int64(len(fakeBin))},
				},
			}, priv)
			_ = json.NewEncoder(w).Encode(sm)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	d, client, baseURL, cleanup := startUpdateTestDaemon(
		t, "", protocol.ProfileFullUser,
		func(c *identity.Config) {
			c.UpdatePublicKey = pubHex
			c.UpdateManifestURL = srvURL + "/beta.json"
		},
		[]protocol.Capability{protocol.CapExec, protocol.CapTelemetry, protocol.CapSelfUpdate},
	)
	defer cleanup()

	oldBin := filepath.Join(d.Store.Root, "releases", "26.12.14-beta.1", "vorteo-worker")
	_ = os.MkdirAll(filepath.Dir(oldBin), 0755)
	_ = os.WriteFile(oldBin, []byte("old"), 0755)
	_ = os.Symlink(oldBin, d.Store.Path("current"))

	// Hold update-helper.lock indefinitely to simulate a stuck helper or same-UID holder!
	stuckLock, ok, err := acquireUpdateFileLock(updateHelperLockPath(d.Store.Root), true)
	if err != nil || !ok {
		t.Fatalf("setup stuck lock: ok=%v err=%v", ok, err)
	}
	defer releaseUpdateFileLock(stuckLock)

	d.updater.httpClient = srv.Client()
	d.updater.skipExecCheck = true
	d.updater.serviceRegFn = func() bool { return true }
	d.updater.drainTimeout = 2 * time.Second
	d.updater.rollbackTTL = 1 * time.Second
	d.updater.watchdogGrace = 150 * time.Millisecond
	d.updater.watchdogLockCap = 300 * time.Millisecond
	d.updater.cleanupFn = func(_, _ string) {}
	d.updater.launchConfirmFn = func(_, _, _ string) error { return nil }

	resp, err := client.Post(baseURL+"/v1/update", "application/json", bytes.NewBufferString(`{"channel":"beta"}`))
	if err != nil {
		t.Fatalf("POST /v1/update: %v", err)
	}
	resp.Body.Close()

	// Even with update-helper.lock STILL HELD, watchdog must hit lockCap and recover cleanly!
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		if !d.Scheduler.IsUpdateDraining() {
			break
		}
		time.Sleep(40 * time.Millisecond)
	}
	if d.Scheduler.IsUpdateDraining() {
		t.Fatal("SF2 violated: watchdog stayed blocked forever on stuck update-helper.lock")
	}
	if cur, _ := os.Readlink(d.Store.Path("current")); cur != oldBin {
		t.Fatalf("SF2: current=%q, want %q", cur, oldBin)
	}
	execResp, err := client.Post(baseURL+"/v1/exec/start", "application/json", bytes.NewBufferString(`{"command":"echo ok","cwd":"`+d.Store.Root+`"}`))
	if err != nil {
		t.Fatalf("POST /v1/exec/start after SF2 recovery: %v", err)
	}
	execResp.Body.Close()
	if execResp.StatusCode != http.StatusOK {
		t.Fatalf("SF2: exec after recovery status = %d, want 200", execResp.StatusCode)
	}
	if a, f := countTerminalUpdateAudits(t, d); a != 0 || f != 1 {
		t.Fatalf("SF2 audits: applied=%d failed=%d, want 0/1", a, f)
	}
}

// The companion app follows a daemon update only once that update is terminal, applied, and for
// the version now running. Anything else does nothing, and a panic in the swap is contained.
func TestCompanionSyncGateAndPanicContainment(t *testing.T) {
	stateDir := t.TempDir()
	store, err := identity.Init(stateDir, identity.Config{
		Name:       "companion-gate",
		Profile:    protocol.ProfileFullUser,
		AuditMode:  protocol.AuditModeBuffered,
		ListenAddr: "none",
	})
	if err != nil {
		t.Fatal(err)
	}
	d, err := New(store)
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	calls := 0
	d.companionApplyFn = func(_, _, _, _, _ string) updater.CompanionSyncRecord {
		calls++
		return updater.CompanionSyncRecord{State: "updated"}
	}
	applied := updater.ApplyResult{AttemptID: "att-1", NewVersion: BuildVersion, NewTarget: "x"}
	persist := func(res updater.ApplyResult) {
		t.Helper()
		if err := updater.PersistPendingUpdate(stateDir, res); err != nil {
			t.Fatal(err)
		}
	}

	// No update on record.
	d.syncCompanionAfterReconcile()
	// Rolled back, failed, or for another version.
	rolledBack := applied
	rolledBack.RolledBack = true
	persist(rolledBack)
	d.syncCompanionAfterReconcile()
	failed := applied
	failed.Error = "health check failed"
	persist(failed)
	d.syncCompanionAfterReconcile()
	other := applied
	other.NewVersion = "99.0.0"
	persist(other)
	d.syncCompanionAfterReconcile()
	// Applied for this version, but an update is still pending.
	persist(applied)
	if err := updater.SavePendingTransition(stateDir, updater.PendingTransition{AttemptID: "att-2"}); err != nil {
		t.Fatal(err)
	}
	d.syncCompanionAfterReconcile()
	if calls != 0 {
		t.Fatalf("the companion app was touched %d time(s) without a confirmed update", calls)
	}
	// Terminal and applied for the running version: now it runs.
	if err := updater.ClearPendingTransition(stateDir); err != nil {
		t.Fatal(err)
	}
	d.syncCompanionAfterReconcile()
	if calls != 1 {
		t.Fatalf("expected the companion sync to run once, ran %d", calls)
	}
	// A panic in the swap is contained and recorded against the attempt.
	d.companionApplyFn = func(_, _, _, _, _ string) updater.CompanionSyncRecord { panic("boom") }
	d.syncCompanionAfterReconcile()
	rec := updater.LoadCompanionSync(stateDir)
	if rec == nil || rec.State != "failed" || rec.AttemptID != "att-1" || !rec.Retried {
		t.Fatalf("expected the panic recorded as a handled failure, got %+v", rec)
	}
}

func TestFollowedUpdateWaitsForAcceptedJobsAndNeverStopsOne(t *testing.T) {
	d, client, baseURL, cleanup := startUpdateTestDaemon(
		t, "", protocol.ProfileFullUser, nil,
		[]protocol.Capability{protocol.CapExec, protocol.CapTelemetry, protocol.CapSelfUpdate},
	)
	defer cleanup()
	var started []string
	start := func(command string) int {
		t.Helper()
		body, _ := json.Marshal(map[string]string{"command": command, "cwd": d.Store.Root})
		resp, err := client.Post(baseURL+"/v1/exec/start", "application/json", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var job protocol.JobSnapshot
		if json.NewDecoder(resp.Body).Decode(&job) == nil && job.JobID != "" {
			started = append(started, job.JobID)
		}
		return resp.StatusCode
	}
	if code := start("sleep 1.5"); code >= 300 {
		t.Fatalf("exec/start status = %d", code)
	}

	// Out of time: the job keeps running and new work is accepted again.
	if !d.Scheduler.CloseIntakeForUpdate() {
		t.Fatal("a busy Node refused to hold new jobs back")
	}
	if code := start("true"); code < 400 {
		t.Fatalf("a new job was accepted while the Node waited to update: %d", code)
	}
	if d.waitForAcceptedJobs(100*time.Millisecond, "26.12.25-beta.1", "host", "tenant") {
		t.Fatal("the update went ahead with a job still running")
	}
	if d.Scheduler.ActiveCount() != 1 {
		t.Fatal("the running job was stopped")
	}
	if code := start("true"); code >= 300 {
		t.Fatalf("new jobs stayed refused after the wait ended: %d", code)
	}

	// Another linked Host cannot start the next wait straight away.
	if d.holdNewJobs() {
		t.Fatal("a second wait began right after the first")
	}
	d.updater.lastFollowDrain = time.Now().Add(-followDrainGap)

	// Finished, but nobody has read the results: a restart would lose them.
	if !d.holdNewJobs() {
		t.Fatal("a later wait was refused")
	}
	for deadline := time.Now().Add(20 * time.Second); d.Scheduler.ActiveCount() > 0; {
		if time.Now().After(deadline) {
			t.Fatal("the jobs did not finish")
		}
		time.Sleep(50 * time.Millisecond)
	}
	if d.waitForAcceptedJobs(600*time.Millisecond, "26.12.25-beta.1", "host", "tenant") {
		t.Fatal("the update went ahead with unread results")
	}

	// Read: admission is closed for the update.
	if len(started) != 2 {
		t.Fatalf("started jobs = %v", started)
	}
	for _, id := range started {
		if _, err := d.Scheduler.Wait(context.Background(), "", protocol.ExecWaitRequest{JobID: id, TimeoutSec: 10}); err != nil {
			t.Fatal(err)
		}
	}
	if !d.Scheduler.CloseIntakeForUpdate() {
		t.Fatal("a wait was refused")
	}
	if !d.waitForAcceptedJobs(10*time.Second, "26.12.25-beta.1", "host", "tenant") {
		t.Fatal("the update did not go ahead after the results were read")
	}
	if d.Scheduler.ActiveCount() != 0 || !d.Scheduler.IsUpdateDraining() {
		t.Fatal("the update must begin idle and with admission closed")
	}

	// A paused queue never empties, so waiting on it would only refuse work.
	d.Scheduler.SetUpdateDraining(false)
	d.Scheduler.SetLocalPaused(true)
	if d.Scheduler.CloseIntakeForUpdate() {
		t.Fatal("a paused Node was asked to wait")
	}

	// Pausing during a wait ends it at once.
	d.Scheduler.SetLocalPaused(false)
	if !d.Scheduler.CloseIntakeForUpdate() {
		t.Fatal("a wait was refused")
	}
	d.Scheduler.SetLocalPaused(true)
	begun := time.Now()
	if d.waitForAcceptedJobs(time.Minute, "26.12.25-beta.1", "host", "tenant") || time.Since(begun) > 10*time.Second {
		t.Fatal("a pause did not end the wait")
	}
}
