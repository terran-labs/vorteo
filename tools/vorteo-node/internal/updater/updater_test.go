package updater_test

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/protocol"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/updater"
)

func TestUpdaterChannelDowngradeURLAndSizeGuards(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	bin := []byte("#!/bin/sh\necho ok\n")
	sum := sha256.Sum256(bin)
	digest := hex.EncodeToString(sum[:])

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/oversized" {
			_, _ = w.Write(bytes.Repeat([]byte("X"), 1024))
			return
		}
		_, _ = w.Write(bin)
	}))
	defer srv.Close()

	// 1. Pretty-printed SignedManifest still verifies via json.Compact canonicalization!
	sm, err := updater.SignManifest(updater.ManifestPayload{
		Channel:     "beta",
		Version:     "26.12.105-beta.2",
		WireVersion: protocol.WireVersion,
		PublishedAt: 1_700_000_200,
		Artifacts: map[string]updater.Artifact{
			"darwin/arm64": {URL: srv.URL + "/bin", SHA256: digest, Size: int64(len(bin))},
		},
	}, priv)
	if err != nil {
		t.Fatal(err)
	}
	pretty, err := json.MarshalIndent(sm, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	var reloaded updater.SignedManifest
	if err := json.Unmarshal(pretty, &reloaded); err != nil {
		t.Fatal(err)
	}
	if _, err := updater.VerifyManifest(reloaded, pub); err != nil {
		t.Fatalf("expected pretty-printed manifest to verify cleanly, got: %v", err)
	}

	root := t.TempDir()
	baseMgr := func() *updater.Manager {
		return &updater.Manager{
			ReleasesDir:     filepath.Join(root, "releases"),
			CurrentLink:     filepath.Join(root, "current"),
			PrevLink:        filepath.Join(root, "previous"),
			PubKey:          pub,
			ExpectedChannel: "stable",
			CurrentVersion:  "26.12.105-beta.2",
			LastPublishedAt: 1_700_000_200,
			RollbackTTL:     time.Second,
		}
	}

	// 2. Channel mismatch rejected.
	mgr := baseMgr()
	if _, err := mgr.ApplyFromManifest(context.Background(), sm, "darwin/arm64"); err == nil {
		t.Fatal("expected channel mismatch (beta vs stable) to be rejected")
	}

	// 3. Version downgrade rejected.
	smOldVer, err := updater.SignManifest(updater.ManifestPayload{
		Channel:     "beta",
		Version:     "26.12.105-beta.1",
		WireVersion: protocol.WireVersion,
		PublishedAt: 1_700_000_300,
		Artifacts: map[string]updater.Artifact{
			"darwin/arm64": {URL: srv.URL + "/bin", SHA256: digest, Size: int64(len(bin))},
		},
	}, priv)
	if err != nil {
		t.Fatal(err)
	}
	mgr = baseMgr()
	mgr.ExpectedChannel = "beta"
	if _, err := mgr.ApplyFromManifest(context.Background(), smOldVer, "darwin/arm64"); err == nil {
		t.Fatal("expected version downgrade to be rejected")
	}

	// 4. PublishedAt timestamp downgrade rejected.
	smOldTs, err := updater.SignManifest(updater.ManifestPayload{
		Channel:     "beta",
		Version:     "26.12.105-beta.3",
		WireVersion: protocol.WireVersion,
		PublishedAt: 1_700_000_100,
		Artifacts: map[string]updater.Artifact{
			"darwin/arm64": {URL: srv.URL + "/bin", SHA256: digest, Size: int64(len(bin))},
		},
	}, priv)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.ApplyFromManifest(context.Background(), smOldTs, "darwin/arm64"); err == nil {
		t.Fatal("expected publishedAt downgrade to be rejected")
	}

	// 5. Non-HTTPS non-loopback artifact URL rejected.
	smHTTP, err := updater.SignManifest(updater.ManifestPayload{
		Channel:     "beta",
		Version:     "26.12.105-beta.4",
		WireVersion: protocol.WireVersion,
		PublishedAt: 1_700_000_400,
		Artifacts: map[string]updater.Artifact{
			"darwin/arm64": {URL: "http://evil.example.com/vorteo-node", SHA256: digest, Size: int64(len(bin))},
		},
	}, priv)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.ApplyFromManifest(context.Background(), smHTTP, "darwin/arm64"); err == nil {
		t.Fatal("expected non-HTTPS non-loopback artifact URL to be rejected")
	}

	// 6. Oversized download stream rejected via LimitReader.
	smOversize, err := updater.SignManifest(updater.ManifestPayload{
		Channel:     "beta",
		Version:     "26.12.105-beta.5",
		WireVersion: protocol.WireVersion,
		PublishedAt: 1_700_000_500,
		Artifacts: map[string]updater.Artifact{
			"darwin/arm64": {URL: srv.URL + "/oversized", SHA256: digest, Size: int64(len(bin))},
		},
	}, priv)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.ApplyFromManifest(context.Background(), smOversize, "darwin/arm64"); err == nil {
		t.Fatal("expected oversized download stream to be rejected")
	}

	// 7. Invalid version string (path traversal) rejected.
	if _, err := updater.SignManifest(updater.ManifestPayload{
		Channel: "beta",
		Version: "../escape",
	}, priv); err == nil {
		t.Fatal("expected invalid version string to be rejected")
	}
}

// Neither version could open the log, so a rollback did not bring the Node back.
func TestUpdateIsNotInstalledWhenItRefusesTheNodesOwnLog(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	program := []byte("#!/bin/sh\n[ \"$1 $2\" = 'audit verify' ] || exit 9\n! grep -q refused \"$6\"\n")
	sum := sha256.Sum256(program)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(program) }))
	defer srv.Close()
	manifest, err := updater.SignManifest(updater.ManifestPayload{
		Channel: "beta", Version: "26.12.15-beta.2", WireVersion: 1, PublishedAt: 1,
		Artifacts: map[string]updater.Artifact{"test/test": {URL: srv.URL, SHA256: hex.EncodeToString(sum[:]), Size: int64(len(program))}},
	}, priv)
	if err != nil {
		t.Fatal(err)
	}

	state := t.TempDir()
	write := func(name, text string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(state, name), []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(state, "audit"), 0700); err != nil {
		t.Fatal(err)
	}
	write("node.crt", "")
	write("audit/head.json", "")
	write("audit/events.jsonl", "refused")
	current := filepath.Join(state, "current")
	if err := os.Symlink("old", current); err != nil {
		t.Fatal(err)
	}
	restarts := 0
	mgr := &updater.Manager{
		ReleasesDir: filepath.Join(state, "releases"), CurrentLink: current, PrevLink: filepath.Join(state, "previous"),
		PubKey: pub, HTTPClient: srv.Client(), RestartFn: func() error { restarts++; return nil },
	}

	_, err = mgr.ApplyFromManifest(context.Background(), manifest, "test/test")
	if err == nil || !strings.Contains(err.Error(), "does not accept this node's audit log") {
		t.Fatalf("err = %v", err)
	}
	if target, _ := os.Readlink(current); target != "old" || restarts != 0 {
		t.Fatalf("current = %q after %d restarts, want the running version untouched", target, restarts)
	}

	write("audit/events.jsonl", "accepted")
	if _, err := mgr.StageFromManifest(context.Background(), manifest, "test/test"); err != nil {
		t.Fatalf("a version that accepts the log was refused: %v", err)
	}

	write("audit/events.jsonl", "refused")
	if err := os.Remove(filepath.Join(state, "audit", "head.json")); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.StageFromManifest(context.Background(), manifest, "test/test"); err == nil {
		t.Fatal("a log without its checkpoint was not checked")
	}
}
