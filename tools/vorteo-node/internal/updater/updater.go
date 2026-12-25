// Package updater implements Ed25519-verified channel manifests, dual-slot atomic
// binary replacement, and 60-second health-check automatic rollback.
package updater

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/identity"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/protocol"
)

const maxArtifactBytes int64 = 256 << 20 // 256 MiB safety cap

// Artifact describes one OS/arch binary inside a release channel manifest.
type Artifact struct {
	URL    string `json:"url"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

// ManifestPayload is the canonical payload signed by the release Ed25519 key.
type ManifestPayload struct {
	Channel            string              `json:"channel"` // "beta" | "stable"
	Version            string              `json:"version"` // e.g. "26.12.100-beta.1"
	WireVersion        int                 `json:"wireVersion"`
	PublishedAt        int64               `json:"publishedAt"`
	Artifacts          map[string]Artifact `json:"artifacts"`                    // key: "<os>/<arch>", e.g. "darwin/arm64"
	CompanionArtifacts map[string]Artifact `json:"companionArtifacts,omitempty"` // optional menu bar / tray companion archives
}

// SignedManifest wraps ManifestPayload with its base64-encoded Ed25519 signature.
type SignedManifest struct {
	Payload   json.RawMessage `json:"payload"`
	Signature string          `json:"signature"`
}

func marshalCompact(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// ValidateDownloadURL requires https:// unless the URL targets loopback (for local tests).
func ValidateDownloadURL(rawURL string) error {
	u, err := url.Parse(rawURL)
	if err != nil {
		return fmt.Errorf("invalid URL %q: %w", rawURL, err)
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		if u.Host == "" {
			return fmt.Errorf("URL missing host: %q", rawURL)
		}
		return nil
	case "http":
		host := strings.ToLower(u.Hostname())
		if host == "localhost" {
			return nil
		}
		if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
			return nil
		}
		return fmt.Errorf("refusing non-HTTPS URL %q (only https:// or loopback http:// allowed)", rawURL)
	default:
		return fmt.Errorf("unsupported URL scheme %q", u.Scheme)
	}
}

// SignManifest creates a SignedManifest using an Ed25519 private key over compact JSON payload bytes.
func SignManifest(payload ManifestPayload, priv ed25519.PrivateKey) (SignedManifest, error) {
	if !protocol.NameRE.MatchString(payload.Version) {
		return SignedManifest{}, fmt.Errorf("invalid release version %q", payload.Version)
	}
	if payload.Channel != "beta" && payload.Channel != "stable" {
		return SignedManifest{}, fmt.Errorf("invalid release channel %q", payload.Channel)
	}
	raw, err := marshalCompact(payload)
	if err != nil {
		return SignedManifest{}, err
	}
	sig := ed25519.Sign(priv, domainBytes(raw))
	return SignedManifest{
		Payload:   raw,
		Signature: base64.StdEncoding.EncodeToString(sig),
	}, nil
}

// VerifyManifest verifies the Ed25519 signature (canonicalizing insignificant JSON whitespace
// via json.Compact so pretty-printed manifests never break signatures) and validates payload fields.
func VerifyManifest(sm SignedManifest, pub ed25519.PublicKey) (ManifestPayload, error) {
	if len(pub) != ed25519.PublicKeySize {
		return ManifestPayload{}, errors.New("invalid Ed25519 public key size")
	}
	sig, err := base64.StdEncoding.DecodeString(sm.Signature)
	if err != nil || len(sig) != ed25519.SignatureSize {
		return ManifestPayload{}, errors.New("invalid manifest signature encoding")
	}
	verified := ed25519.Verify(pub, domainBytes(sm.Payload), sig)
	if !verified {
		var compact bytes.Buffer
		if err := json.Compact(&compact, sm.Payload); err == nil {
			verified = ed25519.Verify(pub, domainBytes(compact.Bytes()), sig)
		}
	}
	if !verified {
		return ManifestPayload{}, errors.New("manifest signature verification failed")
	}
	var payload ManifestPayload
	if err := json.Unmarshal(sm.Payload, &payload); err != nil {
		return ManifestPayload{}, fmt.Errorf("invalid manifest payload: %w", err)
	}
	if payload.Version == "" || payload.Channel == "" {
		return ManifestPayload{}, errors.New("manifest missing channel or version")
	}
	if payload.Channel != "beta" && payload.Channel != "stable" {
		return ManifestPayload{}, fmt.Errorf("unsupported manifest channel %q", payload.Channel)
	}
	if !protocol.NameRE.MatchString(payload.Version) {
		return ManifestPayload{}, fmt.Errorf("invalid manifest version %q", payload.Version)
	}
	return payload, nil
}

func domainBytes(raw []byte) []byte {
	out := make([]byte, 0, len("vorteo-node-manifest-v1\x00")+len(raw))
	out = append(out, "vorteo-node-manifest-v1\x00"...)
	out = append(out, raw...)
	return out
}

// CompareVersions compares two CalVer/SemVer strings (e.g. "26.12.100-beta.1" vs "26.12.100").
// Returns -1 if a < b, 0 if a == b, +1 if a > b.
func CompareVersions(a, b string) int {
	aCore, aPre, aHasPre := strings.Cut(a, "-")
	bCore, bPre, bHasPre := strings.Cut(b, "-")

	aParts := strings.Split(aCore, ".")
	bParts := strings.Split(bCore, ".")
	n := max(len(aParts), len(bParts))
	for i := 0; i < n; i++ {
		var ai, bi int64
		var aOK, bOK bool
		if i < len(aParts) {
			v, err := strconv.ParseInt(aParts[i], 10, 64)
			if err == nil {
				ai, aOK = v, true
			}
		} else {
			aOK = true
		}
		if i < len(bParts) {
			v, err := strconv.ParseInt(bParts[i], 10, 64)
			if err == nil {
				bi, bOK = v, true
			}
		} else {
			bOK = true
		}
		if aOK && bOK {
			if ai < bi {
				return -1
			}
			if ai > bi {
				return 1
			}
			continue
		}
		as, bs := "", ""
		if i < len(aParts) {
			as = aParts[i]
		}
		if i < len(bParts) {
			bs = bParts[i]
		}
		if as < bs {
			return -1
		}
		if as > bs {
			return 1
		}
	}

	// Same core version: release (no prerelease) > prerelease.
	if !aHasPre && !bHasPre {
		return 0
	}
	if !aHasPre && bHasPre {
		return 1
	}
	if aHasPre && !bHasPre {
		return -1
	}
	// Compare dot-separated prerelease identifiers numerically when both are integers.
	ap := strings.Split(aPre, ".")
	bp := strings.Split(bPre, ".")
	pn := max(len(ap), len(bp))
	for i := 0; i < pn; i++ {
		if i >= len(ap) {
			return -1
		}
		if i >= len(bp) {
			return 1
		}
		ai, aErr := strconv.ParseInt(ap[i], 10, 64)
		bi, bErr := strconv.ParseInt(bp[i], 10, 64)
		if aErr == nil && bErr == nil {
			if ai < bi {
				return -1
			}
			if ai > bi {
				return 1
			}
			continue
		}
		if ap[i] < bp[i] {
			return -1
		}
		if ap[i] > bp[i] {
			return 1
		}
	}
	return 0
}

// Manager handles staged downloads, atomic symlink swaps, and health-checked rollbacks.
type Manager struct {
	ReleasesDir     string
	CurrentLink     string
	PrevLink        string
	PubKey          ed25519.PublicKey
	ExpectedChannel string // if non-empty, manifest channel must match
	CurrentVersion  string // if non-empty, refuse downgrades below this version
	LastPublishedAt int64  // if > 0, refuse manifests with older publishedAt
	HTTPClient      *http.Client
	RestartFn       func() error
	HealthFn        func(ctx context.Context) error
	RollbackTTL     time.Duration
	// CompanionHooks overrides how the companion app is stopped and reopened (tests only).
	CompanionHooks *CompanionSwapHooks
}

// ApplyResult summarizes an update attempt and whether rollback occurred.
type ApplyResult struct {
	AttemptID      string `json:"attemptId,omitempty"`
	PreviousTarget string `json:"previousTarget,omitempty"`
	NewVersion     string `json:"newVersion"`
	NewPublishedAt int64  `json:"newPublishedAt,omitempty"`
	NewTarget      string `json:"newTarget"`
	RolledBack     bool   `json:"rolledBack"`
	Error          string `json:"error,omitempty"`
	Timestamp      int64  `json:"timestamp,omitempty"`
}

// StageFromManifest verifies a signed manifest, enforces channel, URL, and anti-downgrade rules,
// and downloads + SHA-256-verifies the target binary into ReleasesDir without swapping symlinks
// or restarting the service.
func (m *Manager) StageFromManifest(ctx context.Context, sm SignedManifest, platformKey string) (ApplyResult, error) {
	if platformKey == "" {
		platformKey = runtime.GOOS + "/" + runtime.GOARCH
	}
	payload, err := VerifyManifest(sm, m.PubKey)
	if err != nil {
		return ApplyResult{}, err
	}
	if m.ExpectedChannel != "" && payload.Channel != m.ExpectedChannel {
		return ApplyResult{}, fmt.Errorf("manifest channel %q does not match expected channel %q", payload.Channel, m.ExpectedChannel)
	}
	if m.LastPublishedAt > 0 && payload.PublishedAt > 0 && payload.PublishedAt < m.LastPublishedAt {
		return ApplyResult{}, fmt.Errorf("refusing manifest downgrade: publishedAt %d < %d", payload.PublishedAt, m.LastPublishedAt)
	}
	if m.CurrentVersion != "" && CompareVersions(payload.Version, m.CurrentVersion) < 0 {
		return ApplyResult{}, fmt.Errorf("refusing version downgrade: %s < %s", payload.Version, m.CurrentVersion)
	}

	art, ok := payload.Artifacts[platformKey]
	if !ok {
		return ApplyResult{}, fmt.Errorf("no artifact for platform %s in release %s", platformKey, payload.Version)
	}
	if err := ValidateDownloadURL(art.URL); err != nil {
		return ApplyResult{}, err
	}
	if !protocol.DigestRE.MatchString(art.SHA256) {
		return ApplyResult{}, errors.New("invalid artifact sha256 in manifest")
	}
	if art.Size < 0 {
		return ApplyResult{}, errors.New("invalid negative artifact size in manifest")
	}

	if err := os.MkdirAll(m.ReleasesDir, 0755); err != nil {
		return ApplyResult{}, err
	}
	destDir := filepath.Join(m.ReleasesDir, payload.Version)
	if err := os.MkdirAll(destDir, 0755); err != nil {
		return ApplyResult{}, err
	}
	destBin := filepath.Join(destDir, "vorteo-node")
	if err := m.downloadAndVerify(ctx, art, destBin); err != nil {
		return ApplyResult{}, err
	}
	if err := checkOwnAuditLog(ctx, destBin, filepath.Dir(m.ReleasesDir)); err != nil {
		return ApplyResult{}, err
	}

	// Best-effort: stage the menu bar or tray app that matches this release. A failure is
	// recorded and never fails the update, and the wait is bounded (companionDownloadTimeout).
	// Nothing is installed here; the app is swapped only after the daemon update is confirmed.
	StageCompanionBestEffort(ctx, filepath.Dir(m.ReleasesDir), payload, m.HTTPClient)

	prevTarget, _ := os.Readlink(m.CurrentLink)
	return ApplyResult{
		PreviousTarget: prevTarget,
		NewVersion:     payload.Version,
		NewPublishedAt: payload.PublishedAt,
		NewTarget:      destBin,
	}, nil
}

// checkOwnAuditLog has the new program verify this Node's own audit log. A Node refuses to start
// on a log it cannot verify, and the version before it may refuse the same log, so a rollback
// would not bring the Node back.
func checkOwnAuditLog(ctx context.Context, newBin, stateDir string) error {
	cert := filepath.Join(stateDir, "node.crt")
	log := filepath.Join(stateDir, "audit", "events.jsonl")
	head := filepath.Join(stateDir, "audit", "head.json")
	recorded, logErr := os.Stat(log)
	_, headErr := os.Stat(head)
	if errors.Is(headErr, os.ErrNotExist) &&
		(errors.Is(logErr, os.ErrNotExist) || (logErr == nil && recorded.Size() == 0)) {
		return nil // Nothing has been recorded yet.
	}
	var out []byte
	var err error
	// The running Node may add a record between the reads of its log and its checkpoint.
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Second):
			}
		}
		out, err = exec.CommandContext(ctx, newBin, "audit", "verify", "--cert", cert, "--log", log, "--checkpoint", head).CombinedOutput()
		if err == nil {
			return nil
		}
	}
	return fmt.Errorf("the new version does not accept this node's audit log, so it was not installed: %w (%s)", err, strings.TrimSpace(string(out)))
}

// ApplyFromManifest verifies a signed manifest, enforces channel, URL, and anti-downgrade rules,
// downloads and hashes the matching platform binary, atomically swaps CurrentLink, restarts,
// and auto-rolls back if HealthFn fails within RollbackTTL (default 60s).
func (m *Manager) ApplyFromManifest(ctx context.Context, sm SignedManifest, platformKey string) (ApplyResult, error) {
	res, err := m.StageFromManifest(ctx, sm, platformKey)
	if err != nil {
		return ApplyResult{}, err
	}
	prevTarget := res.PreviousTarget
	destBin := res.NewTarget

	if prevTarget != "" {
		_ = atomicSymlink(prevTarget, m.PrevLink)
	}
	if err := atomicSymlink(destBin, m.CurrentLink); err != nil {
		return res, fmt.Errorf("atomic symlink swap failed: %w", err)
	}

	rollback := func(cause error) (ApplyResult, error) {
		res.Error = cause.Error()
		if prevTarget != "" {
			if rbErr := atomicSymlink(prevTarget, m.CurrentLink); rbErr == nil {
				res.RolledBack = true
				if m.RestartFn != nil {
					_ = m.RestartFn()
				}
			}
		}
		return res, cause
	}

	if m.RestartFn != nil {
		if err := m.RestartFn(); err != nil {
			return rollback(fmt.Errorf("restart failed: %w", err))
		}
	}

	ttl := m.RollbackTTL
	if ttl <= 0 {
		ttl = 60 * time.Second
	}
	if m.HealthFn != nil {
		hCtx, cancel := context.WithTimeout(ctx, ttl)
		defer cancel()
		if err := m.waitForHealth(hCtx); err != nil {
			return rollback(fmt.Errorf("post-update health check failed within %s: %w", ttl, err))
		}
	}
	// The daemon update is confirmed; only now is the companion app replaced. Never fatal.
	if homeDir, err := os.UserHomeDir(); err == nil {
		ApplyStagedCompanion(
			runtime.GOOS,
			filepath.Dir(m.ReleasesDir),
			homeDir,
			res.NewVersion,
			fmt.Sprintf("cli-%s-%d", res.NewVersion, time.Now().UnixNano()),
			m.CompanionHooks,
		)
	}
	return res, nil
}

func (m *Manager) waitForHealth(ctx context.Context) error {
	var lastErr error
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	for {
		if err := m.HealthFn(ctx); err == nil {
			return nil
		} else {
			lastErr = err
		}
		select {
		case <-ctx.Done():
			if lastErr != nil {
				return lastErr
			}
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

func (m *Manager) downloadAndVerify(ctx context.Context, art Artifact, destBin string) error {
	if err := ValidateDownloadURL(art.URL); err != nil {
		return err
	}
	if art.Size > maxArtifactBytes {
		return fmt.Errorf("manifest artifact size %d exceeds %d-byte limit", art.Size, maxArtifactBytes)
	}
	client := m.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 5 * time.Minute}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, art.URL, nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("artifact download failed with HTTP %d", resp.StatusCode)
	}
	tmp, err := os.CreateTemp(filepath.Dir(destBin), ".dl-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)

	readLimit := maxArtifactBytes + 1
	if art.Size > 0 {
		readLimit = art.Size + 1
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(tmp, h), io.LimitReader(resp.Body, readLimit))
	if err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Chmod(0755); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if n > maxArtifactBytes {
		return fmt.Errorf("downloaded artifact exceeds %d-byte limit", maxArtifactBytes)
	}
	if art.Size > 0 && n != art.Size {
		return fmt.Errorf("downloaded size %d != manifest size %d", n, art.Size)
	}
	gotHash := hex.EncodeToString(h.Sum(nil))
	if gotHash != art.SHA256 {
		return fmt.Errorf("downloaded SHA-256 %s != manifest %s", gotHash, art.SHA256)
	}
	return os.Rename(tmpName, destBin)
}

// AtomicSymlink atomically replaces linkPath with a symlink pointing to target.
func AtomicSymlink(target, linkPath string) error {
	return atomicSymlink(target, linkPath)
}

func atomicSymlink(target, linkPath string) error {
	if err := os.MkdirAll(filepath.Dir(linkPath), 0755); err != nil {
		return err
	}
	tmpLink := linkPath + ".tmp-" + fmt.Sprintf("%d", time.Now().UnixNano())
	if err := os.Symlink(target, tmpLink); err != nil {
		return err
	}
	if err := os.Rename(tmpLink, linkPath); err != nil {
		_ = os.Remove(tmpLink)
		return err
	}
	return nil
}

// ParseHexPubKey parses a 64-char hex Ed25519 public key.
func ParseHexPubKey(hexKey string) (ed25519.PublicKey, error) {
	b, err := hex.DecodeString(hexKey)
	if err != nil || len(b) != ed25519.PublicKeySize {
		return nil, errors.New("invalid hex Ed25519 public key")
	}
	return ed25519.PublicKey(b), nil
}

// FetchSignedManifest downloads a SignedManifest JSON from rawURL (requiring https:// or loopback).
func FetchSignedManifest(ctx context.Context, client *http.Client, rawURL string) (SignedManifest, error) {
	if err := ValidateDownloadURL(rawURL); err != nil {
		return SignedManifest{}, err
	}
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return SignedManifest{}, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return SignedManifest{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return SignedManifest{}, fmt.Errorf("manifest fetch returned HTTP %d", resp.StatusCode)
	}
	var sm SignedManifest
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&sm); err != nil {
		return SignedManifest{}, err
	}
	return sm, nil
}

// PendingTransition records an in-flight self-update handed off to an external confirm process
// outside the restarting daemon's service / cgroup.
type PendingTransition struct {
	AttemptID         string `json:"attemptId"`
	PreviousTarget    string `json:"previousTarget"`
	PreviousVersion   string `json:"previousVersion"`
	TargetTarget      string `json:"targetTarget"`
	TargetVersion     string `json:"targetVersion"`
	TargetPublishedAt int64  `json:"targetPublishedAt"`
	Channel           string `json:"channel"`
	HostID            string `json:"hostId"`
	Tenant            string `json:"tenant"`
	StartedAt         int64  `json:"startedAt"`
	DeadlineAt        int64  `json:"deadlineAt"`
	Outcome           string `json:"outcome,omitempty"` // "" while pending; "applied" | "rolling_back" | "rolled_back" | "rollback_failed"
	Error             string `json:"error,omitempty"`
}

// ValidatePendingTransitionPaths enforces SF2: both previous and target binary paths must be
// clean absolute paths strictly inside <stateDir>/releases.
func ValidatePendingTransitionPaths(stateDir string, pt PendingTransition) error {
	releasesDir := filepath.Clean(filepath.Join(stateDir, "releases"))
	if !IsPathStrictlyInside(releasesDir, pt.PreviousTarget) {
		return fmt.Errorf("pending update previousTarget %q is outside %s", pt.PreviousTarget, releasesDir)
	}
	if !IsPathStrictlyInside(releasesDir, pt.TargetTarget) {
		return fmt.Errorf("pending update targetTarget %q is outside %s", pt.TargetTarget, releasesDir)
	}
	return nil
}

// IsPathStrictlyInside reports whether candidate is a clean absolute path strictly beneath dir.
func IsPathStrictlyInside(dir, candidate string) bool {
	if candidate == "" || !filepath.IsAbs(candidate) {
		return false
	}
	cleanDir := filepath.Clean(dir)
	cleanCand := filepath.Clean(candidate)
	rel, err := filepath.Rel(cleanDir, cleanCand)
	if err != nil || rel == "" || rel == "." {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func pendingTransitionPath(stateDir string) string {
	return filepath.Join(stateDir, "pending-update.json")
}

// SavePendingTransition atomically persists a pending update marker before swapping symlinks.
func SavePendingTransition(stateDir string, pt PendingTransition) error {
	return identity.SaveJSON(pendingTransitionPath(stateDir), pt)
}

// LoadPendingTransition reads the pending update marker if one exists.
func LoadPendingTransition(stateDir string) (PendingTransition, error) {
	var pt PendingTransition
	err := identity.LoadJSON(pendingTransitionPath(stateDir), &pt)
	return pt, err
}

// ClearPendingTransition removes the pending update marker after confirmation or rollback.
func ClearPendingTransition(stateDir string) error {
	err := os.Remove(pendingTransitionPath(stateDir))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// PersistPendingUpdate saves a small marker for operator observability and anti-downgrade tracking.
func PersistPendingUpdate(stateDir string, res ApplyResult) error {
	if res.Timestamp == 0 {
		res.Timestamp = time.Now().Unix()
	}
	return identity.SaveJSON(filepath.Join(stateDir, "last-update.json"), res)
}

// LoadLastUpdate reads the previously persisted update marker if present.
func LoadLastUpdate(stateDir string) (ApplyResult, error) {
	var res ApplyResult
	err := identity.LoadJSON(filepath.Join(stateDir, "last-update.json"), &res)
	return res, err
}
