package daemon

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/audit"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/identity"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/protocol"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/sys"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/updater"
)

// DefaultUpdatePublicKey is injected at release build time via -ldflags from the public
// half of VORTEO_NODE_RELEASE_KEY so release binaries verify official manifests out of the box.
var DefaultUpdatePublicKey = ""

const (
	defaultReleaseRepo     = "terran-labs/vorteo"
	officialReleaseBaseURL = "https://github.com/terran-labs/vorteo/releases/download/"
	// maxFollowDrain bounds how long a Host can keep a Node from taking new jobs.
	maxFollowDrain = 30 * time.Minute
	// followDrainGap keeps several linked Hosts from holding new jobs back one after another.
	// It runs from the end of a wait, so it stays below the two hours a Host counts from asking.
	followDrainGap = 90 * time.Minute
)

var validNodeTagRE = regexp.MustCompile(`^node-[0-9A-Za-z][0-9A-Za-z._-]{0,95}$`)

// updateCoordinator serializes Host-initiated and local self-update operations.
type updateCoordinator struct {
	mu              sync.Mutex
	state           string // "" | "idle" | "checking" | "draining" | "applying" | "applied" | "rolled_back" | "failed"
	lastErr         string
	availablePin    string
	targetVer       string
	inFlight        bool
	httpClient      *http.Client
	launchConfirmFn func(prevBin, stateDir, attemptID string) error
	cleanupFn       func(stateDir, attemptID string)
	skipExecCheck   bool
	serviceRegFn    func() bool
	serviceExeFn    func() string
	drainTimeout    time.Duration
	lastFollowDrain time.Time // when this Node last stopped holding new jobs back
	rollbackTTL     time.Duration
	watchdogGrace   time.Duration
	watchdogLockCap time.Duration
	rollbackBackoff time.Duration
	probeFn         func(ctx context.Context, store *identity.Store, expectedVersion string) error
}

func newUpdateCoordinator() *updateCoordinator {
	return &updateCoordinator{
		state:           "idle",
		drainTimeout:    60 * time.Second,
		rollbackTTL:     60 * time.Second,
		watchdogGrace:   45 * time.Second, // S2: > 2x 15s launchctl timeout + 15s rollback tail
		watchdogLockCap: 30 * time.Second, // SF2: hard cap on waiting for update-helper.lock
		rollbackBackoff: 10 * time.Minute,
	}
}

const maxAuditReasonBytes = 512

func truncateReason(s string, maxLen int) string {
	s = strings.TrimSpace(s)
	if maxLen <= 0 || len(s) <= maxLen {
		return s
	}
	return s[:maxLen]
}

// acquireUpdateFileLock acquires an advisory flock on path.
// Lock ordering across all actors is strictly: update-helper.lock -> update-decision.lock.
func acquireUpdateFileLock(path string, nonBlocking bool) (*os.File, bool, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, false, err
	}
	flags := syscall.LOCK_EX
	if nonBlocking {
		flags |= syscall.LOCK_NB
	}
	for {
		err := syscall.Flock(int(f.Fd()), flags)
		if err == nil {
			return f, true, nil
		}
		if errors.Is(err, syscall.EINTR) {
			continue
		}
		_ = f.Close()
		if nonBlocking && (errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN)) {
			return nil, false, nil
		}
		return nil, false, err
	}
}

func releaseUpdateFileLock(f *os.File) {
	if f == nil {
		return
	}
	_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	_ = f.Close()
}

func updateHelperLockPath(stateDir string) string {
	return filepath.Join(stateDir, "update-helper.lock")
}

func updateDecisionLockPath(stateDir string) string {
	return filepath.Join(stateDir, "update-decision.lock")
}

func withUpdateDecisionLock(stateDir string, fn func() error) error {
	f, _, err := acquireUpdateFileLock(updateDecisionLockPath(stateDir), false)
	if err != nil {
		return err
	}
	defer releaseUpdateFileLock(f)
	return fn()
}

func (u *updateCoordinator) snapshot() (state, lastErr string) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.state == "" {
		return "idle", u.lastErr
	}
	return u.state, u.lastErr
}

// ValidateManifestURL ensures a remote Host can only request manifests from official
// terran-labs/vorteo node-* GitHub Releases or the Node's explicitly configured URL.
func ValidateManifestURL(rawURL, configuredURL string) error {
	if err := updater.ValidateDownloadURL(rawURL); err != nil {
		return err
	}
	if configuredURL != "" && rawURL == configuredURL {
		return nil
	}
	if strings.HasPrefix(rawURL, officialReleaseBaseURL) {
		rest := strings.TrimPrefix(rawURL, officialReleaseBaseURL)
		for _, suffix := range []string{"/beta.json", "/stable.json"} {
			if strings.HasSuffix(rest, suffix) {
				tag := strings.TrimSuffix(rest, suffix)
				if validNodeTagRE.MatchString(tag) {
					return nil
				}
			}
		}
	}
	return fmt.Errorf("manifest URL %q is not an allowlisted Vorteo Node release manifest", rawURL)
}

func (d *NodeDaemon) resolveUpdatePublicKey() (ed25519.PublicKey, error) {
	cfg := d.Store.Config()
	pk := strings.TrimSpace(cfg.UpdatePublicKey)
	if pk == "" {
		pk = strings.TrimSpace(DefaultUpdatePublicKey)
	}
	if pk == "" {
		return nil, errors.New("no trusted Ed25519 update public key configured on this Node")
	}
	return updater.ParseHexPubKey(pk)
}

func (d *NodeDaemon) resolveManifestURL(ctx context.Context, req protocol.UpdateRequest, isRemote bool) (manifestURL, channel string, err error) {
	cfg := d.Store.Config()
	cfgChannel := strings.TrimSpace(cfg.UpdateChannel)
	if cfgChannel == "" {
		cfgChannel = "beta"
	}
	reqChannel := strings.TrimSpace(req.Channel)

	// S2/N5: A remote Host cannot switch the Worker to a different update channel than configured locally.
	if isRemote && reqChannel != "" && reqChannel != cfgChannel {
		return "", "", fmt.Errorf("requested channel %q does not match Worker's configured channel %q", reqChannel, cfgChannel)
	}

	channel = reqChannel
	if channel == "" {
		channel = cfgChannel
	}
	if channel != "beta" && channel != "stable" {
		return "", "", fmt.Errorf("invalid update channel %q: must be beta or stable", channel)
	}

	if u := strings.TrimSpace(req.ManifestURL); u != "" {
		if err := ValidateManifestURL(u, cfg.UpdateManifestURL); err != nil {
			return "", "", err
		}
		return u, channel, nil
	}

	if tag := strings.TrimSpace(req.Tag); tag != "" {
		if !validNodeTagRE.MatchString(tag) {
			return "", "", fmt.Errorf("invalid Node release tag %q", tag)
		}
		return fmt.Sprintf("%s%s/%s.json", officialReleaseBaseURL, tag, channel), channel, nil
	}

	if cfg.UpdateManifestURL != "" {
		if err := ValidateManifestURL(cfg.UpdateManifestURL, cfg.UpdateManifestURL); err != nil {
			return "", "", err
		}
		return cfg.UpdateManifestURL, channel, nil
	}

	discCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	tag, err := d.discoverLatestNodeTag(discCtx, channel)
	if err != nil {
		return "", "", err
	}
	return fmt.Sprintf("%s%s/%s.json", officialReleaseBaseURL, tag, channel), channel, nil
}

func (d *NodeDaemon) discoverLatestNodeTag(ctx context.Context, channel string) (string, error) {
	client := d.updater.httpClient
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}
	for page := 1; page <= 5; page++ {
		apiURL := fmt.Sprintf("https://api.github.com/repos/%s/releases?per_page=100&page=%d", defaultReleaseRepo, page)
		httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, apiURL, nil)
		if err != nil {
			return "", err
		}
		httpReq.Header.Set("Accept", "application/vnd.github+json")
		httpReq.Header.Set("User-Agent", "vorteo-node/"+BuildVersion)
		resp, err := client.Do(httpReq)
		if err != nil {
			return "", err
		}
		if resp.StatusCode != http.StatusOK {
			resp.Body.Close()
			return "", fmt.Errorf("GitHub releases API returned HTTP %d", resp.StatusCode)
		}
		var releases []struct {
			TagName string `json:"tag_name"`
			Draft   bool   `json:"draft"`
		}
		err = json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&releases)
		resp.Body.Close()
		if err != nil {
			return "", err
		}
		for _, r := range releases {
			if r.Draft || !strings.HasPrefix(r.TagName, "node-") {
				continue
			}
			isBeta := strings.Contains(r.TagName, "-beta.")
			if channel == "beta" && isBeta {
				return r.TagName, nil
			}
			if channel == "stable" && !isBeta {
				return r.TagName, nil
			}
		}
		if len(releases) < 100 {
			break
		}
	}
	return "", fmt.Errorf("no published node-* release found for channel %q", channel)
}

// verifySelfUpdateRuntime checks S3/N2/platform preconditions:
// - Host-initiated remote self-updates currently require macOS (Linux is refused cleanly until proven on a real systemd host).
// - The running binary resolves through <stateDir>/current.
// - A managed background service is registered AND its plist/unit launches <stateDir>/current.
func (d *NodeDaemon) verifySelfUpdateRuntime() error {
	return d.verifySelfUpdateRuntimeForOS(runtime.GOOS)
}

func (d *NodeDaemon) verifySelfUpdateRuntimeForOS(goos string) error {
	if !d.updater.skipExecCheck {
		if goos != "darwin" {
			return fmt.Errorf("host-initiated remote self-updates are not yet supported on %s; update this host locally with 'vorteo-worker update'", goos)
		}
		currentLink := filepath.Clean(d.Store.Path("current"))
		curLinkTarget, err := os.Readlink(currentLink)
		if err != nil {
			return fmt.Errorf("cannot self-update: %s symlink missing or broken (%v)", currentLink, err)
		}
		if !updater.IsPathStrictlyInside(d.Store.Path("releases"), curLinkTarget) {
			return fmt.Errorf("cannot self-update: %s target %q is outside %s", currentLink, curLinkTarget, d.Store.Path("releases"))
		}
		curTarget, err := filepath.EvalSymlinks(currentLink)
		if err != nil {
			return fmt.Errorf("cannot self-update: %s symlink missing or broken (%v)", currentLink, err)
		}
		exePath, err := os.Executable()
		if err != nil {
			return fmt.Errorf("cannot self-update: resolve current executable: %v", err)
		}
		exeResolved, err := filepath.EvalSymlinks(exePath)
		if err != nil {
			return fmt.Errorf("cannot self-update: resolve executable symlink: %v", err)
		}
		if curTarget != exeResolved {
			return fmt.Errorf("cannot self-update: running executable (%s) does not match %s (%s)", exeResolved, currentLink, curTarget)
		}

		serviceExeFn := d.updater.serviceExeFn
		if serviceExeFn == nil {
			serviceExeFn = sys.ServiceExecutablePath
		}
		svcBin := filepath.Clean(serviceExeFn())
		if svcBin == "" || svcBin == "." {
			return errors.New("cannot self-update: registered service executable path could not be read")
		}
		if svcBin != currentLink {
			return fmt.Errorf("cannot self-update: registered service executes %s instead of %s", svcBin, currentLink)
		}
	}

	serviceCheck := d.updater.serviceRegFn
	if serviceCheck == nil {
		serviceCheck = sys.IsServiceRegistered
	}
	if !serviceCheck() {
		return errors.New("cannot self-update: no registered launchd service found for this Worker")
	}
	if !d.updater.skipExecCheck {
		if err := sys.ServiceRestartPrecheck(); err != nil {
			return err
		}
	}
	return nil
}

func (u *updateCoordinator) hostReleaseAvailable() string {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.availablePin
}

func (d *NodeDaemon) handleUpdate(w http.ResponseWriter, r *http.Request) {
	access, err := d.accessFor(r)
	if err != nil {
		writeJSONError(w, http.StatusForbidden, err.Error())
		return
	}
	cfg := d.Store.Config()
	if !cfg.HostUpdatesAllowed() {
		_, _ = d.Audit.Append(audit.Event{
			Action:   "update.requested",
			Decision: "denied",
			Reason:   "host-initiated updates disabled by Node policy",
			HostID:   access.Peer.HostID,
			Tenant:   access.Peer.Tenant,
		})
		writeJSONError(w, http.StatusForbidden, "host-initiated updates are disabled on this Node")
		return
	}
	// Accept peers with explicit self_update capability or existing full-user drain capability.
	if err := access.RequireCapability(protocol.CapSelfUpdate); err != nil {
		if drainErr := access.RequireCapability(protocol.CapDrain); drainErr != nil {
			writeJSONError(w, http.StatusForbidden, "peer lacks self_update or drain capability")
			return
		}
	}

	var req protocol.UpdateRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		writeJSONError(w, http.StatusBadRequest, "invalid JSON update request")
		return
	}

	if req.FollowHostRelease {
		if !cfg.FollowsHostRelease() {
			writeJSONError(w, http.StatusForbidden, "following Host releases is disabled")
			return
		}
		if !validNodeTagRE.MatchString(req.Tag) || req.ManifestURL != "" {
			writeJSONError(w, http.StatusBadRequest, "following a Host requires a pinned Node tag")
			return
		}
	}
	d.executeUpdateRequest(w, r.Context(), req, access.Peer.HostID, access.Peer.Tenant, true)
}

func (d *NodeDaemon) handleLocalUpdate(w http.ResponseWriter, r *http.Request) {
	var req protocol.UpdateRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		writeJSONError(w, http.StatusBadRequest, "invalid JSON update request")
		return
	}
	d.executeUpdateRequest(w, r.Context(), req, "local-companion", "local", false)
}

func (d *NodeDaemon) executeUpdateRequest(w http.ResponseWriter, ctx context.Context, req protocol.UpdateRequest, hostID, tenant string, isRemote bool) {
	pub, err := d.resolveUpdatePublicKey()
	if err != nil {
		writeJSONError(w, http.StatusPreconditionFailed, err.Error())
		return
	}

	if !req.DryRun {
		if err := d.verifySelfUpdateRuntime(); err != nil {
			writeJSONError(w, http.StatusPreconditionFailed, err.Error())
			return
		}
	}

	// Acquire inFlight lock BEFORE GitHub API discovery or manifest fetch so concurrent
	// update calls never stampede the GitHub API.
	d.updater.mu.Lock()
	if d.updater.inFlight {
		target := d.updater.targetVer
		d.updater.mu.Unlock()
		writeJSON(w, http.StatusConflict, protocol.UpdateResponse{
			Accepted:       false,
			Status:         "applying",
			CurrentVersion: BuildVersion,
			TargetVersion:  target,
			Message:        "an update is already in progress",
		})
		return
	}
	d.updater.inFlight = true
	d.updater.state = "checking"
	d.updater.lastErr = ""
	d.updater.mu.Unlock()

	handedOff := false
	defer func() {
		if !handedOff {
			d.updater.mu.Lock()
			d.updater.inFlight = false
			d.updater.mu.Unlock()
		}
	}()

	manifestURL, channel, err := d.resolveManifestURL(ctx, req, isRemote)
	if err != nil {
		d.setUpdateResult("idle", "")
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}

	fetchCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	sm, err := updater.FetchSignedManifest(fetchCtx, d.updater.httpClient, manifestURL)
	if err != nil {
		d.setUpdateResult("failed", err.Error())
		writeJSONError(w, http.StatusBadGateway, fmt.Sprintf("fetch manifest failed: %v", err))
		return
	}
	payload, err := updater.VerifyManifest(sm, pub)
	if err != nil {
		d.setUpdateResult("failed", err.Error())
		_, _ = d.Audit.Append(audit.Event{
			Action:   "update.requested",
			Decision: "denied",
			Reason:   fmt.Sprintf("manifest verification failed: %v", err),
			HostID:   hostID,
			Tenant:   tenant,
		})
		writeJSONError(w, http.StatusBadRequest, fmt.Sprintf("manifest signature invalid: %v", err))
		return
	}
	if payload.Channel != channel {
		msg := fmt.Sprintf("manifest channel %q does not match expected channel %q", payload.Channel, channel)
		d.setUpdateResult("failed", msg)
		writeJSONError(w, http.StatusBadRequest, msg)
		return
	}

	if req.FollowHostRelease && req.Tag != "node-"+payload.Version {
		d.setUpdateResult("failed", "signed version differs from Host release pin")
		writeJSONError(w, http.StatusBadRequest, "signed version differs from Host release pin")
		return
	}
	if updater.CompareVersions(payload.Version, BuildVersion) <= 0 {
		d.setUpdateResult("idle", "")
		writeJSON(w, http.StatusOK, protocol.UpdateResponse{
			Accepted:       false,
			Status:         "up_to_date",
			CurrentVersion: BuildVersion,
			TargetVersion:  payload.Version,
			Channel:        payload.Channel,
			Message:        "Node is already up to date",
		})
		return
	}

	if req.DryRun {
		if req.FollowHostRelease {
			d.updater.mu.Lock()
			d.updater.availablePin = payload.Version
			d.updater.mu.Unlock()
		}
		d.setUpdateResult("idle", "")
		writeJSON(w, http.StatusOK, protocol.UpdateResponse{
			Accepted:       false,
			Status:         "update_available",
			CurrentVersion: BuildVersion,
			TargetVersion:  payload.Version,
			Channel:        payload.Channel,
			Message:        fmt.Sprintf("verified signed update %s available", payload.Version),
		})
		return
	}

	// N1/N8: Back off after a version just failed or rolled back; clamp future timestamps so
	// backoff is always bounded by rollbackBackoff and never bypassed or stuck.
	if backoff := d.updater.rollbackBackoff; backoff > 0 {
		if last, err := updater.LoadLastUpdate(d.Store.Root); err == nil &&
			(last.RolledBack || last.Error != "") && last.NewVersion == payload.Version && last.Timestamp > 0 {
			elapsed := time.Since(time.Unix(last.Timestamp, 0))
			if elapsed < 0 {
				elapsed = 0
			}
			if remaining := backoff - elapsed; remaining > 0 {
				msg := fmt.Sprintf("version %s recently failed or rolled back; wait %s before retrying or publish a newer release", payload.Version, remaining.Round(time.Second))
				d.setUpdateResult("rolled_back", msg)
				writeJSONError(w, http.StatusConflict, msg)
				return
			}
		}
	}

	// The owner may have opted out, or a job arrived, during the fetch.
	waitForJobs := false
	if req.FollowHostRelease && !d.beginFollowedUpdate() {
		waitForJobs = req.DrainSeconds > 0 && d.Store.Config().FollowsHostRelease() &&
			d.holdNewJobs()
		if !waitForJobs {
			d.setUpdateResult("idle", "")
			writeJSONError(w, http.StatusConflict, "automatic update deferred until enabled and idle")
			return
		}
	}
	d.updater.mu.Lock()
	d.updater.state = "draining"
	d.updater.targetVer = payload.Version
	d.updater.lastErr = ""
	d.updater.mu.Unlock()
	handedOff = true

	_, _ = d.Audit.Append(audit.Event{
		Action:   "update.requested",
		Decision: "allowed",
		HostID:   hostID,
		Tenant:   tenant,
		Metadata: map[string]string{
			"fromVersion": BuildVersion,
			"toVersion":   payload.Version,
			"channel":     payload.Channel,
		},
	})

	go func() {
		if waitForJobs && !d.waitForAcceptedJobs(time.Duration(req.DrainSeconds)*time.Second, payload.Version, hostID, tenant) {
			return
		}
		d.applySignedUpdateAsync(sm, payload, pub, hostID, tenant)
	}()

	writeJSON(w, http.StatusAccepted, protocol.UpdateResponse{
		Accepted:       true,
		Status:         "applying",
		CurrentVersion: BuildVersion,
		TargetVersion:  payload.Version,
		Channel:        payload.Channel,
		Message:        fmt.Sprintf("draining active jobs and applying verified update %s", payload.Version),
	})
}

// beginFollowedUpdate closes admission for a followed Host release if the owner still allows
// it and nothing is running, queued or being transferred.
func (d *NodeDaemon) beginFollowedUpdate() bool {
	return d.Store.Config().FollowsHostRelease() && d.activeTransfers.Load() == 0 &&
		d.Scheduler.BeginIdleUpdate()
}

// holdNewJobs starts refusing new jobs, unless this Node did so recently for any Host.
func (d *NodeDaemon) holdNewJobs() bool {
	d.updater.mu.Lock()
	last := d.updater.lastFollowDrain
	d.updater.mu.Unlock()
	if !last.IsZero() && time.Since(last) < followDrainGap {
		return false
	}
	return d.Scheduler.CloseIntakeForUpdate()
}

func (d *NodeDaemon) releaseNewJobs() {
	d.updater.mu.Lock()
	d.updater.lastFollowDrain = time.Now()
	d.updater.mu.Unlock()
	d.Scheduler.ReopenIntake()
}

// waitForAcceptedJobs holds new jobs back until the accepted ones have finished and their
// results were read, then closes admission for the update. It never stops a job: out of time,
// paused or switched off by the owner, the Node takes new jobs again and the Host asks another
// time.
func (d *NodeDaemon) waitForAcceptedJobs(limit time.Duration, version, hostID, tenant string) bool {
	defer d.releaseNewJobs()
	deadline := time.Now().Add(min(limit, maxFollowDrain))
	reason := "accepted jobs did not finish, or their results were not read, in time"
	for time.Now().Before(deadline) {
		if d.beginFollowedUpdate() {
			return true
		}
		if !d.Store.Config().FollowsHostRelease() {
			reason = "automatic updates were switched off during the wait"
			break
		}
		if d.Scheduler.QueueHeld() {
			reason = "the job queue was paused during the wait"
			break
		}
		time.Sleep(250 * time.Millisecond)
	}
	d.setUpdateResult("idle", "")
	_, _ = d.Audit.Append(audit.Event{
		Action:   "update.deferred",
		Decision: "denied",
		Reason:   reason,
		HostID:   hostID,
		Tenant:   tenant,
		Metadata: map[string]string{"targetVersion": version},
	})
	return false
}

func (d *NodeDaemon) setUpdateResult(state, errMsg string) {
	d.updater.mu.Lock()
	d.updater.state = state
	d.updater.lastErr = errMsg
	d.updater.inFlight = false
	d.updater.mu.Unlock()
}

func (d *NodeDaemon) applySignedUpdateAsync(sm updater.SignedManifest, payload updater.ManifestPayload, pub ed25519.PublicKey, hostID, tenant string) {
	// BL1: Keep updateDraining set across the restart so no queued job starts and gets killed.
	// Only release updateDraining on failure paths or if the daemon-side watchdog recovers from a dead helper.
	d.Scheduler.SetUpdateDraining(true)
	keepDraining := false
	defer func() {
		if !keepDraining {
			d.Scheduler.SetUpdateDraining(false)
		}
	}()

	drainDeadline := time.Now().Add(d.updater.drainTimeout)
	for (d.Scheduler.ActiveCount() > 0 || d.activeTransfers.Load() > 0) && time.Now().Before(drainDeadline) {
		time.Sleep(250 * time.Millisecond)
	}
	// B3/N7: Fail closed if active jobs or in-flight transfers remain after the drain timeout.
	if activeJobs, activeXfers := d.Scheduler.ActiveCount(), d.activeTransfers.Load(); activeJobs > 0 || activeXfers > 0 {
		errMsg := fmt.Sprintf("drain timed out with %d active jobs", activeJobs)
		if activeXfers > 0 {
			errMsg = fmt.Sprintf("drain timed out with %d active jobs and %d active transfers", activeJobs, activeXfers)
		}
		d.setUpdateResult("failed", errMsg)
		_, _ = d.Audit.Append(audit.Event{
			Action:   "update.failed",
			Decision: "denied",
			Reason:   errMsg,
			HostID:   hostID,
			Tenant:   tenant,
			Metadata: map[string]string{
				"targetVersion": payload.Version,
				"rolledBack":    "false",
			},
		})
		return
	}

	d.updater.mu.Lock()
	d.updater.state = "applying"
	httpClient := d.updater.httpClient
	launchConfirmFn := d.updater.launchConfirmFn
	rollbackTTL := d.updater.rollbackTTL
	d.updater.mu.Unlock()

	if rollbackTTL <= 0 {
		rollbackTTL = 60 * time.Second
	}

	var lastPublishedAt int64
	if prev, err := updater.LoadLastUpdate(d.Store.Root); err == nil && !prev.RolledBack {
		lastPublishedAt = prev.NewPublishedAt
	}

	currentLink := d.Store.Path("current")
	prevLink := d.Store.Path("previous")
	mgr := &updater.Manager{
		ReleasesDir:     d.Store.Path("releases"),
		CurrentLink:     currentLink,
		PrevLink:        prevLink,
		PubKey:          pub,
		ExpectedChannel: payload.Channel,
		CurrentVersion:  BuildVersion,
		LastPublishedAt: lastPublishedAt,
		HTTPClient:      httpClient,
	}

	platformKey := runtime.GOOS + "/" + runtime.GOARCH
	stageCtx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	staged, err := mgr.StageFromManifest(stageCtx, sm, platformKey)
	if err != nil {
		d.recordAsyncFailure(payload.Version, hostID, tenant, false, err.Error())
		return
	}
	if staged.PreviousTarget == "" {
		d.recordAsyncFailure(payload.Version, hostID, tenant, false, "missing previous target on current symlink")
		return
	}

	// N3: Recheck active jobs/transfers immediately before swapping current (download may take up to 5m).
	if activeJobs, activeXfers := d.Scheduler.ActiveCount(), d.activeTransfers.Load(); activeJobs > 0 || activeXfers > 0 {
		errMsg := fmt.Sprintf("active work appeared before symlink swap (%d jobs, %d transfers)", activeJobs, activeXfers)
		d.recordAsyncFailure(payload.Version, hostID, tenant, false, errMsg)
		return
	}

	// Persist PendingTransition BEFORE swapping symlinks so the detached confirm process
	// has authoritative rollback metadata even if this daemon is killed mid-transition.
	deadlineSecs := int64((rollbackTTL + time.Second - 1) / time.Second)
	if deadlineSecs < 1 {
		deadlineSecs = 1
	}
	now := time.Now()
	pt := updater.PendingTransition{
		AttemptID:         fmt.Sprintf("upd-%d", now.UnixNano()),
		PreviousTarget:    staged.PreviousTarget,
		PreviousVersion:   BuildVersion,
		TargetTarget:      staged.NewTarget,
		TargetVersion:     staged.NewVersion,
		TargetPublishedAt: staged.NewPublishedAt,
		Channel:           payload.Channel,
		HostID:            hostID,
		Tenant:            tenant,
		StartedAt:         now.Unix(),
		DeadlineAt:        now.Unix() + deadlineSecs,
	}
	// S1: Validate release paths before swapping current so the helper can never reject on invalid paths.
	if err := updater.ValidatePendingTransitionPaths(d.Store.Root, pt); err != nil {
		d.recordAsyncFailure(payload.Version, hostID, tenant, false, err.Error())
		return
	}
	if err := withUpdateDecisionLock(d.Store.Root, func() error {
		if err := updater.SavePendingTransition(d.Store.Root, pt); err != nil {
			return fmt.Errorf("save pending update marker: %w", err)
		}
		_ = updater.AtomicSymlink(staged.PreviousTarget, prevLink)
		if err := updater.AtomicSymlink(staged.NewTarget, currentLink); err != nil {
			_ = updater.ClearPendingTransition(d.Store.Root)
			return fmt.Errorf("swap current symlink: %w", err)
		}
		return nil
	}); err != nil {
		d.recordAsyncFailure(payload.Version, hostID, tenant, false, err.Error())
		return
	}

	if launchConfirmFn == nil {
		launchConfirmFn = sys.LaunchDetachedConfirm
	}
	if err := launchConfirmFn(staged.PreviousTarget, d.Store.Root, pt.AttemptID); err != nil {
		// N1: Check update-helper.lock non-blocking before rolling back; if the helper actually
		// started despite launchctl returning an error, hand off cleanly to the watchdog.
		hLock, acquired, _ := acquireUpdateFileLock(updateHelperLockPath(d.Store.Root), true)
		if !acquired {
			keepDraining = true
			go d.watchPendingTransition(pt, currentLink, rollbackTTL)
			return
		}
		var rbOK bool
		_ = withUpdateDecisionLock(d.Store.Root, func() error {
			rbOK = updater.AtomicSymlink(staged.PreviousTarget, currentLink) == nil
			_ = updater.ClearPendingTransition(d.Store.Root)
			return nil
		})
		releaseUpdateFileLock(hLock)
		d.recordAsyncFailure(payload.Version, hostID, tenant, rbOK, fmt.Sprintf("launch detached confirm helper: %v", err))
		return
	}

	// Keep updateDraining active until launchd kills this process, and start the S1/S2 daemon-side
	// watchdog in case the helper fails to exec, crashes, or exits without restarting us.
	keepDraining = true
	go d.watchPendingTransition(pt, currentLink, rollbackTTL)
}

// watchPendingTransition enforces S1 & S2: if this old daemon is still alive after rollbackTTL +
// watchdogGrace, wait until update-helper.lock is released (never racing a live helper), then
// unconditionally recover current (if still at TargetTarget), clear any leftover marker for this
// attempt, release updateDraining + inFlight, and record the single terminal failure outcome.
func (d *NodeDaemon) watchPendingTransition(pt updater.PendingTransition, currentLink string, rollbackTTL time.Duration) {
	d.updater.mu.Lock()
	grace := d.updater.watchdogGrace
	lockCap := d.updater.watchdogLockCap
	cleanupFn := d.updater.cleanupFn
	d.updater.mu.Unlock()
	if grace <= 0 {
		grace = 45 * time.Second
	}
	if lockCap <= 0 {
		lockCap = 30 * time.Second
	}
	if cleanupFn == nil {
		cleanupFn = sys.CleanupDetachedConfirm
	}

	waitDur := rollbackTTL + grace
	if fromDeadline := time.Until(time.Unix(pt.DeadlineAt, 0).Add(grace)); fromDeadline > waitDur {
		waitDur = fromDeadline
	}
	if waitDur > 0 {
		timer := time.NewTimer(waitDur)
		defer timer.Stop()
		<-timer.C
	}

	// SF2: Poll update-helper.lock non-blocking up to lockCap so a stuck holder cannot leave
	// this daemon draining forever.
	var helperLock *os.File
	lockDeadline := time.Now().Add(lockCap)
	for {
		f, acquired, lockErr := acquireUpdateFileLock(updateHelperLockPath(d.Store.Root), true)
		if lockErr != nil {
			log.Printf("WARNING: watchdog error acquiring update-helper.lock: %v", lockErr)
			break
		}
		if acquired {
			helperLock = f
			break
		}
		if !time.Now().Before(lockDeadline) {
			log.Printf("WARNING: watchdog exceeded %s cap waiting on update-helper.lock for attempt %s; forcing recovery", lockCap, pt.AttemptID)
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if helperLock != nil {
		defer releaseUpdateFileLock(helperLock)
	}

	var (
		restored     bool
		errMsg       string
		alreadySaved bool
	)
	_ = withUpdateDecisionLock(d.Store.Root, func() error {
		if linkTarget, linkErr := os.Readlink(currentLink); linkErr == nil {
			if linkTarget == pt.TargetTarget && pt.PreviousTarget != "" {
				if rbErr := updater.AtomicSymlink(pt.PreviousTarget, currentLink); rbErr == nil {
					restored = true
				}
			} else if linkTarget == pt.PreviousTarget {
				restored = true
			}
		}

		if cur, err := updater.LoadPendingTransition(d.Store.Root); err == nil && cur.AttemptID == pt.AttemptID {
			if cur.Error != "" {
				errMsg = truncateReason(cur.Error, maxAuditReasonBytes)
			}
			_ = updater.ClearPendingTransition(d.Store.Root)
		}

		if last, err := updater.LoadLastUpdate(d.Store.Root); err == nil && last.AttemptID == pt.AttemptID {
			alreadySaved = true
			restored = last.RolledBack
			if last.Error != "" {
				errMsg = truncateReason(last.Error, maxAuditReasonBytes)
			}
		}

		if errMsg == "" {
			errMsg = "detached update confirm helper did not restart daemon before deadline"
		}
		if !alreadySaved {
			res := updater.ApplyResult{
				AttemptID:      pt.AttemptID,
				PreviousTarget: pt.PreviousTarget,
				NewVersion:     pt.TargetVersion,
				NewPublishedAt: pt.TargetPublishedAt,
				NewTarget:      pt.TargetTarget,
				RolledBack:     restored,
				Error:          errMsg,
			}
			if pErr := updater.PersistPendingUpdate(d.Store.Root, res); pErr != nil {
				log.Printf("warning: persist watchdog update result: %v", pErr)
			}
		}
		return nil
	})

	cleanupFn(d.Store.Root, pt.AttemptID)
	d.Scheduler.SetUpdateDraining(false)
	d.recordAsyncFailure(pt.TargetVersion, pt.HostID, pt.Tenant, restored, errMsg)
}

// reconcilePendingUpdateOnBoot enforces SF1, S3 & SF3: sweeps leftover confirm plists without
// taking update-helper.lock (skipping any active marker's attempt), then consumes pending-update.json
// under update-decision.lock so every attempt produces exactly one terminal audit event.
func (d *NodeDaemon) reconcilePendingUpdateOnBoot(ctx context.Context) {
	pt, err := updater.LoadPendingTransition(d.Store.Root)
	if err != nil {
		// SF3: Sweep without taking update-helper.lock so we never disarm a starting helper.
		sys.SweepConfirmPlists(d.Store.Root, "")
		return
	}
	sys.SweepConfirmPlists(d.Store.Root, pt.AttemptID)

	if err := updater.ValidatePendingTransitionPaths(d.Store.Root, pt); err != nil {
		_ = withUpdateDecisionLock(d.Store.Root, func() error {
			if cur, loadErr := updater.LoadPendingTransition(d.Store.Root); loadErr == nil && cur.AttemptID == pt.AttemptID {
				log.Printf("warning: clearing invalid pending-update.json on boot: %v", err)
				_ = updater.ClearPendingTransition(d.Store.Root)
			}
			return nil
		})
		return
	}
	curTarget, linkErr := os.Readlink(d.Store.Path("current"))
	if linkErr != nil {
		return
	}

	d.updater.mu.Lock()
	probeFn := d.updater.probeFn
	d.updater.mu.Unlock()
	if probeFn == nil {
		probeFn = ProbeLiveDaemonVersion
	}

	// Case A: Booted into TargetVersion with current pointing to it (Outcome "" or helper-recorded "applied").
	if BuildVersion == pt.TargetVersion && curTarget == pt.TargetTarget && (pt.Outcome == "" || pt.Outcome == "applied") {
		if pt.Outcome == "" {
			probeCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
			probeErr := waitForLiveVersion(probeCtx, d.Store, pt.TargetVersion, 150*time.Millisecond, probeFn)
			cancel()
			if probeErr != nil {
				log.Printf("warning: boot self-probe for pending update %s failed: %v", pt.TargetVersion, probeErr)
				return
			}
		}
		_ = withUpdateDecisionLock(d.Store.Root, func() error {
			cur, loadErr := updater.LoadPendingTransition(d.Store.Root)
			if loadErr != nil || cur.AttemptID != pt.AttemptID || (cur.Outcome != "" && cur.Outcome != "applied") {
				// S3: Helper already claimed rollback or marker was cleared; stand down!
				return nil
			}
			nowTarget, readErr := os.Readlink(d.Store.Path("current"))
			if readErr != nil || nowTarget != cur.TargetTarget {
				return nil
			}
			res := updater.ApplyResult{
				AttemptID:      cur.AttemptID,
				PreviousTarget: cur.PreviousTarget,
				NewVersion:     cur.TargetVersion,
				NewPublishedAt: cur.TargetPublishedAt,
				NewTarget:      cur.TargetTarget,
				RolledBack:     false,
			}
			if pErr := updater.PersistPendingUpdate(d.Store.Root, res); pErr != nil {
				log.Printf("warning: persist confirmed update result: %v", pErr)
			}
			d.setUpdateResult("applied", "")
			_, _ = d.Audit.Append(audit.Event{
				Action:   "update.applied",
				Decision: "allowed",
				HostID:   cur.HostID,
				Tenant:   cur.Tenant,
				Metadata: map[string]string{
					"attemptId":   cur.AttemptID,
					"fromVersion": cur.PreviousVersion,
					"toVersion":   cur.TargetVersion,
				},
			})
			_ = updater.ClearPendingTransition(d.Store.Root)
			return nil
		})
		return
	}

	// Case B: Booted into PreviousVersion with current pointing to it after helper claimed rollback
	// (including "rollback_failed" when the previous version came up slowly after helper's 15s wait).
	if BuildVersion == pt.PreviousVersion && curTarget == pt.PreviousTarget &&
		(pt.Outcome == "rolling_back" || pt.Outcome == "rolled_back" || pt.Outcome == "rollback_failed") {
		_ = withUpdateDecisionLock(d.Store.Root, func() error {
			cur, loadErr := updater.LoadPendingTransition(d.Store.Root)
			if loadErr != nil || cur.AttemptID != pt.AttemptID {
				return nil
			}
			if cur.Outcome != "rolling_back" && cur.Outcome != "rolled_back" && cur.Outcome != "rollback_failed" {
				return nil
			}
			nowTarget, readErr := os.Readlink(d.Store.Path("current"))
			if readErr != nil || nowTarget != cur.PreviousTarget {
				return nil
			}
			errMsg := truncateReason(cur.Error, maxAuditReasonBytes)
			if errMsg == "" {
				errMsg = fmt.Sprintf("update to %s failed verification and rolled back", cur.TargetVersion)
			}
			res := updater.ApplyResult{
				AttemptID:      cur.AttemptID,
				PreviousTarget: cur.PreviousTarget,
				NewVersion:     cur.TargetVersion,
				NewPublishedAt: cur.TargetPublishedAt,
				NewTarget:      cur.TargetTarget,
				RolledBack:     true,
				Error:          errMsg,
			}
			if pErr := updater.PersistPendingUpdate(d.Store.Root, res); pErr != nil {
				log.Printf("warning: persist rolled-back update result: %v", pErr)
			}
			d.recordAsyncFailure(cur.TargetVersion, cur.HostID, cur.Tenant, true, errMsg)
			_ = updater.ClearPendingTransition(d.Store.Root)
			return nil
		})
		return
	}

	// Case C: Helper left a terminal outcome (e.g. rollback_failed) on a different booted version,
	// or an unconsumed stale/mismatched marker -> consume terminal outcome once or clear stale marker.
	_ = withUpdateDecisionLock(d.Store.Root, func() error {
		cur, loadErr := updater.LoadPendingTransition(d.Store.Root)
		if loadErr != nil || cur.AttemptID != pt.AttemptID {
			return nil
		}
		if cur.Outcome == "rollback_failed" || cur.Outcome == "rolled_back" {
			errMsg := truncateReason(cur.Error, maxAuditReasonBytes)
			if errMsg == "" {
				errMsg = fmt.Sprintf("update to %s failed", cur.TargetVersion)
			}
			d.recordAsyncFailure(cur.TargetVersion, cur.HostID, cur.Tenant, cur.Outcome == "rolled_back", errMsg)
			_ = updater.ClearPendingTransition(d.Store.Root)
			return nil
		}
		nowTarget, _ := os.Readlink(d.Store.Path("current"))
		if cur.DeadlineAt > 0 && time.Now().After(time.Unix(cur.DeadlineAt, 0).Add(2*time.Minute)) {
			log.Printf("warning: clearing expired pending-update.json on boot (target=%s, running=%s)", cur.TargetVersion, BuildVersion)
			_ = updater.ClearPendingTransition(d.Store.Root)
		} else if nowTarget != cur.TargetTarget && nowTarget != cur.PreviousTarget {
			log.Printf("warning: clearing mismatched pending-update.json on boot (current=%s)", nowTarget)
			_ = updater.ClearPendingTransition(d.Store.Root)
		}
		return nil
	})
}

func (d *NodeDaemon) recordAsyncFailure(targetVersion, hostID, tenant string, rolledBack bool, errMsg string) {
	errMsg = truncateReason(errMsg, maxAuditReasonBytes)
	state := "failed"
	if rolledBack {
		state = "rolled_back"
	}
	d.setUpdateResult(state, errMsg)
	_, _ = d.Audit.Append(audit.Event{
		Action:   "update.failed",
		Decision: "denied",
		Reason:   errMsg,
		HostID:   hostID,
		Tenant:   tenant,
		Metadata: map[string]string{
			"targetVersion": targetVersion,
			"rolledBack":    boolString(rolledBack),
		},
	})
}

// ConfirmHooks customizes restart/health probing in tests; production uses real OS services
// and live socket + mTLS probes.
type ConfirmHooks struct {
	RestartFn     func() (bool, error)
	ProbeFn       func(ctx context.Context, store *identity.Store, expectedVersion string) error
	CleanupFn     func(stateDir, attemptID string)
	PollEvery     time.Duration
	RollbackWait  time.Duration
	ReconcileWait time.Duration
}

// RunDetachedUpdateConfirm executes OUTSIDE the restarting Worker service (launched via a
// per-attempt launchd job using the previous known-good binary). It holds update-helper.lock
// for its entire lifetime (excluding the daemon watchdog), refuses to start past DeadlineAt,
// re-checks the marker before every restart, claims rollback atomically under update-decision.lock
// (excluding boot reconciliation), and cleans up its per-attempt job even on early error.
func RunDetachedUpdateConfirm(ctx context.Context, stateDir string, hooks *ConfirmHooks) error {
	cleanupFn := sys.CleanupDetachedConfirm
	if hooks != nil && hooks.CleanupFn != nil {
		cleanupFn = hooks.CleanupFn
	}
	attemptID := ""
	// N5: Register cleanup BEFORE loading the marker so early failures still unload/clean plists.
	defer func() {
		cleanupFn(stateDir, attemptID)
	}()

	// S2/SF3: Retry briefly when acquiring update-helper.lock so transient contention cannot disarm the helper.
	var (
		helperLock *os.File
		acquired   bool
		lockErr    error
	)
	for i := 0; i < 15; i++ {
		helperLock, acquired, lockErr = acquireUpdateFileLock(updateHelperLockPath(stateDir), true)
		if lockErr != nil {
			return fmt.Errorf("acquire update helper lock: %w", lockErr)
		}
		if acquired {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !acquired {
		log.Printf("another update confirm helper or watchdog holds update-helper.lock; exiting")
		return nil
	}
	defer releaseUpdateFileLock(helperLock)

	store, err := identity.Open(stateDir)
	if err != nil {
		return fmt.Errorf("open worker state: %w", err)
	}
	currentLink := store.Path("current")

	// S2/SF2/N5: Validate marker under update-decision.lock with ZERO grace past DeadlineAt.
	var (
		pt        updater.PendingTransition
		proceed   bool
		loadError error
	)
	_ = withUpdateDecisionLock(stateDir, func() error {
		loaded, lErr := updater.LoadPendingTransition(stateDir)
		if lErr != nil {
			if !errors.Is(lErr, os.ErrNotExist) {
				loadError = fmt.Errorf("load pending update: %w", lErr)
			}
			return nil
		}
		pt = loaded
		attemptID = pt.AttemptID
		curTarget, linkErr := os.Readlink(currentLink)
		if pathErr := updater.ValidatePendingTransitionPaths(stateDir, pt); pathErr != nil {
			log.Printf("ignoring invalid pending update marker: %v", pathErr)
			_ = updater.ClearPendingTransition(stateDir)
			return nil
		}
		if pt.Outcome != "" {
			log.Printf("ignoring already-handled pending update marker (outcome=%s)", pt.Outcome)
			return nil
		}
		if linkErr != nil || curTarget != pt.TargetTarget {
			log.Printf("ignoring stale pending update marker: current=%q != target=%q", curTarget, pt.TargetTarget)
			_ = updater.ClearPendingTransition(stateDir)
			return nil
		}
		if pt.DeadlineAt <= 0 || !time.Now().Before(time.Unix(pt.DeadlineAt, 0)) {
			// N5: If just expired (<= 2m past DeadlineAt) while current still points to the unconfirmed
			// target, restore current to PreviousTarget and record rolled_back so next boot / watchdog
			// emits the single audit event; long-expired markers (> 2m) are stale and cleared untouched.
			if pt.DeadlineAt > 0 && time.Now().Before(time.Unix(pt.DeadlineAt, 0).Add(2*time.Minute)) {
				log.Printf("expired pending update marker (deadline=%d); restoring current without restarting", pt.DeadlineAt)
				_ = updater.AtomicSymlink(pt.PreviousTarget, currentLink)
				pt.Outcome = "rolled_back"
				pt.Error = "update confirm helper started after deadline"
				_ = updater.SavePendingTransition(stateDir, pt)
			} else {
				log.Printf("ignoring expired pending update marker (deadline=%d)", pt.DeadlineAt)
				_ = updater.ClearPendingTransition(stateDir)
			}
			return nil
		}
		proceed = true
		return nil
	})
	if loadError != nil {
		return loadError
	}
	if !proceed {
		return nil
	}

	// SF2: Enforce a hard lifetime ceiling on the helper (DeadlineAt + 45s) so it always exits
	// cleanly and releases update-helper.lock.
	lifeCtx, lifeCancel := context.WithDeadline(ctx, time.Unix(pt.DeadlineAt, 0).Add(45*time.Second))
	defer lifeCancel()

	restartFn := sys.RestartRegisteredService
	probeFn := ProbeLiveDaemonVersion
	pollEvery := 300 * time.Millisecond
	rollbackWait := 15 * time.Second
	reconcileWait := 3 * time.Second
	if hooks != nil {
		if hooks.RestartFn != nil {
			restartFn = hooks.RestartFn
		}
		if hooks.ProbeFn != nil {
			probeFn = hooks.ProbeFn
		}
		if hooks.PollEvery > 0 {
			pollEvery = hooks.PollEvery
		}
		if hooks.RollbackWait > 0 {
			rollbackWait = hooks.RollbackWait
		}
		if hooks.ReconcileWait > 0 {
			reconcileWait = hooks.ReconcileWait
		}
	}

	// S2: Re-check marker's AttemptID, Outcome, current symlink, and deadline immediately before kickstart.
	stillValid := false
	_ = withUpdateDecisionLock(stateDir, func() error {
		cur, lErr := updater.LoadPendingTransition(stateDir)
		curTarget, linkErr := os.Readlink(currentLink)
		if lErr == nil && cur.AttemptID == pt.AttemptID && cur.Outcome == "" &&
			linkErr == nil && curTarget == pt.TargetTarget &&
			time.Now().Before(time.Unix(cur.DeadlineAt, 0)) {
			stillValid = true
		}
		return nil
	})
	if !stillValid {
		log.Printf("standing down before kickstart: marker changed or expired for attempt %s", pt.AttemptID)
		return nil
	}

	var failureCause error
	restarted, rErr := restartFn()
	if rErr != nil {
		failureCause = fmt.Errorf("restart service: %w", rErr)
	} else if !restarted {
		failureCause = errors.New("no registered service was restarted")
	}

	if failureCause == nil {
		deadline := time.Unix(pt.DeadlineAt, 0)
		waitCtx, cancel := context.WithDeadline(lifeCtx, deadline)
		failureCause = waitForLiveVersion(waitCtx, store, pt.TargetVersion, pollEvery, probeFn)
		cancel()
	}

	if failureCause == nil {
		// SF1: Wait briefly for the newly booted daemon to consume pending-update.json itself.
		// If it has not yet consumed it, record Outcome="applied" in the marker (NEVER clearing it)
		// so the daemon consumes and audits it cleanly on boot.
		if !waitForPendingCleared(lifeCtx, stateDir, reconcileWait, pollEvery) {
			var persistErr error
			_ = withUpdateDecisionLock(stateDir, func() error {
				cur, lErr := updater.LoadPendingTransition(stateDir)
				if lErr != nil || cur.AttemptID != pt.AttemptID || cur.Outcome != "" {
					return nil
				}
				cur.Outcome = "applied"
				if sErr := updater.SavePendingTransition(stateDir, cur); sErr != nil {
					persistErr = fmt.Errorf("save applied outcome marker: %w", sErr)
					return nil
				}
				res := updater.ApplyResult{
					AttemptID:      pt.AttemptID,
					PreviousTarget: pt.PreviousTarget,
					NewVersion:     pt.TargetVersion,
					NewPublishedAt: pt.TargetPublishedAt,
					NewTarget:      pt.TargetTarget,
					RolledBack:     false,
				}
				if pErr := updater.PersistPendingUpdate(stateDir, res); pErr != nil {
					persistErr = fmt.Errorf("persist confirmed update result: %w", pErr)
					return nil
				}
				return nil
			})
			if persistErr != nil {
				return persistErr
			}
		}
		return nil
	}

	// S3: Atomically claim rollback under update-decision.lock before touching current or restarting.
	// If the newly booted daemon already confirmed and cleared the marker, stand down cleanly!
	var (
		claimedRollback bool
		swapErr         error
	)
	_ = withUpdateDecisionLock(stateDir, func() error {
		cur, lErr := updater.LoadPendingTransition(stateDir)
		if lErr != nil || cur.AttemptID != pt.AttemptID || cur.Outcome != "" {
			return nil
		}
		claimedRollback = true
		cur.Outcome = "rolling_back"
		cur.Error = truncateReason(failureCause.Error(), maxAuditReasonBytes)
		pt = cur
		if saveErr := updater.SavePendingTransition(stateDir, cur); saveErr != nil {
			log.Printf("warning: save rollback marker before restore: %v", saveErr)
		}
		if rbErr := updater.AtomicSymlink(cur.PreviousTarget, currentLink); rbErr != nil {
			swapErr = fmt.Errorf("restore current symlink: %w", rbErr)
		}
		return nil
	})
	if !claimedRollback {
		// S3: Target daemon won the decision lock and already confirmed applied; do not roll back!
		return nil
	}

	var rollbackErr error
	if swapErr != nil {
		rollbackErr = swapErr
	} else {
		// S2: Re-check attempt ID immediately before rollback kickstart.
		canKickstart := false
		_ = withUpdateDecisionLock(stateDir, func() error {
			cur, lErr := updater.LoadPendingTransition(stateDir)
			if lErr == nil && cur.AttemptID == pt.AttemptID && cur.Outcome == "rolling_back" {
				canKickstart = true
			}
			return nil
		})
		if !canKickstart {
			return failureCause
		}
		rbRestarted, rbRestartErr := restartFn()
		if rbRestartErr != nil {
			rollbackErr = fmt.Errorf("restart previous service: %w", rbRestartErr)
		} else if !rbRestarted {
			rollbackErr = errors.New("previous service was not restarted")
		} else {
			rbCtx, rbCancel := context.WithTimeout(lifeCtx, rollbackWait)
			prevErr := waitForLiveVersion(rbCtx, store, pt.PreviousVersion, pollEvery, probeFn)
			rbCancel()
			if prevErr != nil {
				rollbackErr = fmt.Errorf("previous version %s failed health check after rollback: %w", pt.PreviousVersion, prevErr)
			}
		}
	}

	// SF6/SF1/SF4: Only claim RolledBack=true when PreviousVersion came back healthy; never clear
	// the marker on helper fallback paths and gate last-update.json writes on the marker still
	// belonging to this attempt so we never contradict a daemon that already consumed it.
	rolledBackVerified := rollbackErr == nil
	combinedErr := failureCause
	if rollbackErr != nil {
		combinedErr = fmt.Errorf("%v; rollback failed: %v", failureCause, rollbackErr)
	}

	if rolledBackVerified {
		if !waitForPendingCleared(lifeCtx, stateDir, reconcileWait, pollEvery) {
			_ = withUpdateDecisionLock(stateDir, func() error {
				cur, lErr := updater.LoadPendingTransition(stateDir)
				if lErr != nil || cur.AttemptID != pt.AttemptID {
					return nil
				}
				cur.Outcome = "rolled_back"
				cur.Error = truncateReason(failureCause.Error(), maxAuditReasonBytes)
				_ = updater.SavePendingTransition(stateDir, cur)
				res := updater.ApplyResult{
					AttemptID:      pt.AttemptID,
					PreviousTarget: pt.PreviousTarget,
					NewVersion:     pt.TargetVersion,
					NewPublishedAt: pt.TargetPublishedAt,
					NewTarget:      pt.TargetTarget,
					RolledBack:     true,
					Error:          cur.Error,
				}
				if pErr := updater.PersistPendingUpdate(stateDir, res); pErr != nil {
					log.Printf("warning: persist fallback rolled_back result: %v", pErr)
				}
				return nil
			})
		}
		return combinedErr
	}

	_ = withUpdateDecisionLock(stateDir, func() error {
		cur, lErr := updater.LoadPendingTransition(stateDir)
		if lErr != nil || cur.AttemptID != pt.AttemptID {
			// SF4: Daemon already consumed this marker and recorded the authentic outcome; stand down!
			return nil
		}
		cur.Outcome = "rollback_failed"
		cur.Error = truncateReason(combinedErr.Error(), maxAuditReasonBytes)
		_ = updater.SavePendingTransition(stateDir, cur)
		res := updater.ApplyResult{
			AttemptID:      pt.AttemptID,
			PreviousTarget: pt.PreviousTarget,
			NewVersion:     pt.TargetVersion,
			NewPublishedAt: pt.TargetPublishedAt,
			NewTarget:      pt.TargetTarget,
			RolledBack:     false,
			Error:          cur.Error,
		}
		if pErr := updater.PersistPendingUpdate(stateDir, res); pErr != nil {
			log.Printf("warning: persist failed rollback result: %v", pErr)
		}
		return nil
	})
	return combinedErr
}

func waitForPendingCleared(ctx context.Context, stateDir string, maxWait, pollEvery time.Duration) bool {
	if pollEvery <= 0 {
		pollEvery = 150 * time.Millisecond
	}
	deadline := time.Now().Add(maxWait)
	for {
		if _, err := updater.LoadPendingTransition(stateDir); errors.Is(err, os.ErrNotExist) {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(pollEvery):
		}
	}
}

func waitForLiveVersion(
	ctx context.Context,
	store *identity.Store,
	expectedVersion string,
	pollEvery time.Duration,
	probeFn func(ctx context.Context, store *identity.Store, expectedVersion string) error,
) error {
	var lastErr error
	ticker := time.NewTicker(pollEvery)
	defer ticker.Stop()
	for {
		pCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		err := probeFn(pCtx, store, expectedVersion)
		cancel()
		if err == nil {
			return nil
		}
		lastErr = err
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

// ProbeLiveDaemonVersion verifies B2: the running daemon actually answers live requests on
// its private control socket AND (when inbound listening is enabled) on self-pinned mTLS
// /v1/health, matching nodeId, fingerprint, profile, and exact target version.
func ProbeLiveDaemonVersion(ctx context.Context, store *identity.Store, expectedVersion string) error {
	cfg := store.Config()

	// 1. Verify private Unix control socket (/local/status).
	sockPath := LocalControlSocketPath(store.Root)
	unixClient := &http.Client{
		Timeout: 2 * time.Second,
		Transport: &http.Transport{
			DialContext: func(dCtx context.Context, _, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(dCtx, "unix", sockPath)
			},
		},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://unix/local/status", nil)
	if err != nil {
		return err
	}
	resp, err := unixClient.Do(req)
	if err != nil {
		return fmt.Errorf("control socket /local/status unreachable: %w", err)
	}
	var localSt LocalStatusResponse
	decErr := json.NewDecoder(io.LimitReader(resp.Body, 256*1024)).Decode(&localSt)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || decErr != nil {
		return fmt.Errorf("control socket /local/status bad response (http %d, err=%v)", resp.StatusCode, decErr)
	}
	if !localSt.OK || localSt.NodeID != cfg.NodeID || localSt.Fingerprint != store.FP || localSt.Profile != cfg.Profile {
		return fmt.Errorf("control socket identity mismatch (nodeId=%s profile=%s)", localSt.NodeID, localSt.Profile)
	}
	if expectedVersion != "" && localSt.Version != expectedVersion {
		return fmt.Errorf("control socket reports version %q, want %q", localSt.Version, expectedVersion)
	}

	// 2. When inbound listener is configured, also verify self-pinned mTLS /v1/health.
	addr := strings.TrimSpace(cfg.ListenAddr)
	if addr != "" && addr != "none" {
		host, port, splitErr := net.SplitHostPort(addr)
		if splitErr != nil {
			return fmt.Errorf("invalid listenAddr %q: %w", addr, splitErr)
		}
		if host == "" || host == "0.0.0.0" || host == "::" {
			host = "127.0.0.1"
		}
		certPEM, err := store.CertPEM()
		if err != nil {
			return fmt.Errorf("read cert: %w", err)
		}
		tlsCfg, err := store.ClientTLSConfig(store.FP, certPEM)
		if err != nil {
			return fmt.Errorf("self-pinned tls config: %w", err)
		}
		tlsClient := &http.Client{
			Timeout: 2 * time.Second,
			Transport: &http.Transport{
				TLSClientConfig: tlsCfg,
			},
		}
		defer tlsClient.CloseIdleConnections()
		hReq, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://"+net.JoinHostPort(host, port)+"/v1/health", nil)
		if err != nil {
			return err
		}
		hResp, err := tlsClient.Do(hReq)
		if err != nil {
			return fmt.Errorf("mTLS /v1/health unreachable: %w", err)
		}
		var health HealthResponse
		hDecErr := json.NewDecoder(io.LimitReader(hResp.Body, 64*1024)).Decode(&health)
		hResp.Body.Close()
		if hResp.StatusCode != http.StatusOK || hDecErr != nil {
			return fmt.Errorf("mTLS /v1/health bad response (http %d, err=%v)", hResp.StatusCode, hDecErr)
		}
		if !health.OK || health.NodeID != cfg.NodeID || health.Fingerprint != store.FP || health.Profile != cfg.Profile {
			return fmt.Errorf("mTLS /v1/health identity mismatch (nodeId=%s profile=%s)", health.NodeID, health.Profile)
		}
		if expectedVersion != "" && health.Version != expectedVersion {
			return fmt.Errorf("mTLS /v1/health reports version %q, want %q", health.Version, expectedVersion)
		}
	}
	return nil
}
