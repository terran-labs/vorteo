// Package daemon wires identity, profiles, scheduler, filesystem ops, transfers,
// audit witnessing, and inbound/outbound mTLS transport into one running Node server.
package daemon

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/audit"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/fsops"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/identity"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/profile"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/protocol"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/sched"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/sys"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/transfer"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/updater"
)

type ctxKeyPeer struct{}

// BuildVersion is overridden via -ldflags at release build time.
var BuildVersion = "0.1.0-dev"

// NodeDaemon owns all runtime subsystems of a running vorteo-worker process.
type NodeDaemon struct {
	Store     *identity.Store
	Audit     *audit.Logger
	Scheduler *sched.Scheduler
	FS        *fsops.Handler
	Transfers *transfer.Manager

	mux        *http.ServeMux
	toolchains map[string]string
	shellStart atomic.Pointer[protocol.ShellStartInfo]
	updater    *updateCoordinator
	// companionApplyFn replaces the companion app swap in tests.
	companionApplyFn func(goos, stateDir, homeDir, version, attemptID string) updater.CompanionSyncRecord
	activeTransfers  atomic.Int64
	mu               sync.RWMutex
	httpServer       *http.Server
	peerSeenMu       sync.RWMutex
	peerLastSeen     map[string]time.Time
}

const (
	shellStartInterval = 6 * time.Hour
	// A slow shell is timed again sooner, so its warning goes away soon after the owner fixes it.
	slowShellStartInterval = 5 * time.Minute
)

// New initializes all subsystems from an opened identity.Store.
func New(store *identity.Store) (*NodeDaemon, error) {
	cfg := store.Config()
	aud, err := audit.Open(store.Path("audit"), cfg.NodeID, store.FP, store.Key, cfg.AuditMode)
	if err != nil {
		return nil, fmt.Errorf("open audit logger: %w", err)
	}
	sc, err := sched.New(store.Path("jobs"), store, aud)
	if err != nil {
		aud.Close()
		return nil, fmt.Errorf("init scheduler: %w", err)
	}
	xf, err := transfer.New(store.Path("transfers"), aud)
	if err != nil {
		aud.Close()
		return nil, fmt.Errorf("init transfer manager: %w", err)
	}
	d := &NodeDaemon{
		Store:        store,
		Audit:        aud,
		Scheduler:    sc,
		FS:           fsops.New(aud),
		Transfers:    xf,
		toolchains:   sys.ProbeToolchains(),
		updater:      newUpdateCoordinator(),
		peerLastSeen: map[string]time.Time{},
	}
	d.buildRoutes()
	d.registerPeerWitnesses()
	return d, nil
}

// ReloadPeers forces an immediate reload of peers.json and refreshes live peer witnesses.
func (d *NodeDaemon) ReloadPeers() error {
	if err := d.Store.ReloadPeers(); err != nil {
		return err
	}
	d.registerPeerWitnesses()
	return nil
}

// Close shuts down background workers and flushes durable stores.
func (d *NodeDaemon) Close() error {
	d.Scheduler.Stop()
	return d.Audit.Close()
}

// Handler returns the authenticated HTTP handler shared by inbound mTLS and reverse-dial tunnels.
func (d *NodeDaemon) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/v1/health" {
			if d.authenticateHealthRequest(r) {
				d.handleHealth(w, r)
				return
			}
			writeJSONError(w, http.StatusForbidden, "health probe requires node self-certificate or active linked peer")
			return
		}
		peer, err := d.authenticateRequest(r)
		if err != nil {
			writeJSONError(w, http.StatusForbidden, err.Error())
			return
		}
		ctx := context.WithValue(r.Context(), ctxKeyPeer{}, peer)
		d.mux.ServeHTTP(w, r.WithContext(ctx))
	})
}

func (d *NodeDaemon) authenticateHealthRequest(r *http.Request) bool {
	if _, err := d.authenticateRequest(r); err == nil {
		return true
	}
	if r.TLS == nil || len(r.TLS.PeerCertificates) == 0 {
		return false
	}
	return identity.FingerprintDER(r.TLS.PeerCertificates[0].Raw) == d.Store.FP
}

// HealthResponse describes live serving identity returned by GET /v1/health.
type HealthResponse struct {
	OK           bool                      `json:"ok"`
	NodeID       string                    `json:"nodeId"`
	Name         string                    `json:"name"`
	Version      string                    `json:"version"`
	WireVersion  int                       `json:"wireVersion"`
	Profile      protocol.ExecutionProfile `json:"profile"`
	Fingerprint  string                    `json:"fingerprint"`
	ListenAddr   string                    `json:"listenAddr"`
	AllowedRoots []string                  `json:"allowedRoots,omitempty"`
	PID          int                       `json:"pid"`
}

func (d *NodeDaemon) handleHealth(w http.ResponseWriter, _ *http.Request) {
	cfg := d.Store.Config()
	writeJSON(w, http.StatusOK, HealthResponse{
		OK:           true,
		NodeID:       cfg.NodeID,
		Name:         cfg.Name,
		Version:      BuildVersion,
		WireVersion:  protocol.WireVersion,
		Profile:      cfg.Profile,
		Fingerprint:  d.Store.FP,
		ListenAddr:   cfg.ListenAddr,
		AllowedRoots: cfg.AllowedRoots,
		PID:          os.Getpid(),
	})
}

// Serve runs the inbound mTLS listener, local pressure hook, scheduler loop, and
// outbound reverse-dial workers until ctx is cancelled.
func (d *NodeDaemon) Serve(ctx context.Context) error {
	cfg := d.Store.Config()
	d.Scheduler.Start(ctx)
	go d.watchShellStart(ctx)
	if err := d.StartLocalControl(ctx, LocalControlSocketPath(d.Store.Root)); err != nil {
		log.Printf("warning: local control socket unavailable: %v", err)
	}
	if cfg.PressureSocket != "" {
		if err := d.Scheduler.StartPressureHook(ctx, cfg.PressureSocket); err != nil {
			log.Printf("warning: pressure hook unavailable at %s: %v", cfg.PressureSocket, err)
		}
	}

	// Start outbound reverse-dial tunnels for any peer configured with direction outbound|both.
	for _, peer := range d.Store.ActivePeers() {
		if peer.Endpoint != "" && (peer.Direction == "outbound" || peer.Direction == "both") {
			go d.runReverseDialLoop(ctx, peer)
		}
	}

	if cfg.ListenAddr == "" || cfg.ListenAddr == "none" {
		go d.reconcileUpdateThenSyncCompanion(ctx)
		<-ctx.Done()
		return nil
	}
	return d.ServeOnAddr(ctx, cfg.ListenAddr)
}

// watchShellStart times the account's shell when the daemon starts, which covers installs and
// updates, and then a few times a day, because any tool installer can add a slow start-up line.
func (d *NodeDaemon) watchShellStart(ctx context.Context) {
	if d.Store.Config().Profile != protocol.ProfileFullUser {
		return // This node runs no commands.
	}
	warned := ""
	for {
		wait := shellStartInterval
		if info := (sys.ShellStartProbe{}).Run(ctx); info != nil && ctx.Err() == nil {
			d.shellStart.Store(info)
			if info.Warning != "" {
				wait = slowShellStartInterval
				if warned == "" {
					log.Printf("warning: %s", info.Warning)
				}
			}
			warned = info.Warning
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

// ServeOnAddr starts the inbound TLS 1.3 mTLS HTTP/2 server on addr.
func (d *NodeDaemon) ServeOnAddr(ctx context.Context, addr string) error {
	ln, err := tls.Listen("tcp", addr, d.Store.ServerTLSConfig())
	if err != nil {
		return err
	}
	return d.ServeListener(ctx, ln)
}

// ServeListener serves on a pre-created TLS listener (useful for ephemeral-port tests).
func (d *NodeDaemon) ServeListener(ctx context.Context, ln net.Listener) error {
	srv := &http.Server{
		Handler:           d.Handler(),
		ReadHeaderTimeout: 15 * time.Second,
	}
	d.mu.Lock()
	d.httpServer = srv
	d.mu.Unlock()

	go d.reconcileUpdateThenSyncCompanion(ctx)

	go func() {
		<-ctx.Done()
		shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutCtx)
	}()

	err := srv.Serve(ln)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func (d *NodeDaemon) recordPeerSeen(hostID string) {
	if hostID == "" {
		return
	}
	d.peerSeenMu.Lock()
	d.peerLastSeen[hostID] = time.Now()
	d.peerSeenMu.Unlock()
}

const peerConnectedWindow = 90 * time.Second

func (d *NodeDaemon) peerConnectionSnapshots(now time.Time) []LocalPeerSummary {
	peers := d.Store.ActivePeers()
	d.peerSeenMu.RLock()
	defer d.peerSeenMu.RUnlock()

	out := make([]LocalPeerSummary, 0, len(peers))
	for _, p := range peers {
		label := strings.TrimSpace(p.Label)
		if label == "" {
			label = p.HostID
		}
		item := LocalPeerSummary{
			HostID:         p.HostID,
			Label:          label,
			LastSeenAgoSec: -1,
		}
		if seen, ok := d.peerLastSeen[p.HostID]; ok && !seen.IsZero() {
			ago := int64(now.Sub(seen).Seconds())
			if ago < 0 {
				ago = 0
			}
			item.LastSeenAt = seen.Unix()
			item.LastSeenAgoSec = ago
			item.Connected = now.Sub(seen) <= peerConnectedWindow
		}
		out = append(out, item)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Connected != out[j].Connected {
			return out[i].Connected
		}
		if out[i].LastSeenAt != out[j].LastSeenAt {
			return out[i].LastSeenAt > out[j].LastSeenAt
		}
		return out[i].HostID < out[j].HostID
	})
	return out
}

func (d *NodeDaemon) authenticateRequest(r *http.Request) (identity.PeerGrant, error) {
	if peer, ok := r.Context().Value(ctxKeyPeer{}).(identity.PeerGrant); ok {
		// Re-check revocation on every request even over persistent reverse tunnels!
		live, active := d.Store.LookupPeer(peer.Fingerprint)
		if !active {
			return identity.PeerGrant{}, errors.New("peer revoked")
		}
		d.recordPeerSeen(live.HostID)
		return live, nil
	}
	if r.TLS == nil || len(r.TLS.PeerCertificates) == 0 {
		return identity.PeerGrant{}, errors.New("mutual TLS client certificate required")
	}
	fp := identity.FingerprintDER(r.TLS.PeerCertificates[0].Raw)
	peer, ok := d.Store.LookupPeer(fp)
	if !ok {
		return identity.PeerGrant{}, errors.New("unknown or revoked peer")
	}
	d.recordPeerSeen(peer.HostID)
	return peer, nil
}

func (d *NodeDaemon) buildRoutes() {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/status", d.handleStatus)
	mux.HandleFunc("POST /v1/exec/start", d.handleExecStart)
	mux.HandleFunc("POST /v1/exec/wait", d.handleExecWait)
	mux.HandleFunc("GET /v1/exec/list", d.handleExecList)
	mux.HandleFunc("POST /v1/exec/cancel", d.handleExecCancel)
	mux.HandleFunc("POST /v1/fs", d.handleFS)
	mux.HandleFunc("POST /v1/transfer/init", d.handleTransferInit)
	mux.HandleFunc("PUT /v1/transfer/", d.handleTransferWriteChunk)
	mux.HandleFunc("POST /v1/transfer/", d.handleTransferComplete)
	mux.HandleFunc("GET /v1/transfer/", d.handleTransferGet)
	mux.HandleFunc("GET /v1/audit/events", d.handleAuditEvents)
	mux.HandleFunc("POST /v1/drain", d.handleDrain)
	mux.HandleFunc("POST /v1/update", d.handleUpdate)
	d.mux = mux
}

func (d *NodeDaemon) accessFor(r *http.Request) (profile.AccessContext, error) {
	peer, _ := r.Context().Value(ctxKeyPeer{}).(identity.PeerGrant)
	return profile.Resolve(d.Store.Config(), peer)
}

func (d *NodeDaemon) handleStatus(w http.ResponseWriter, r *http.Request) {
	access, err := d.accessFor(r)
	if err != nil {
		writeJSONError(w, http.StatusForbidden, err.Error())
		return
	}
	cfg := d.Store.Config()
	tel := sys.CollectTelemetry(d.Store.Root)
	ps := d.Scheduler.PressureStatus()
	tel.ReservedMemMiB = ps.ReservedMemMiB
	tel.AvailableMemMiB = ps.AvailableMemMiB
	tel.MinFreeDiskBytes = cfg.MinFreeDiskBytes
	tel.MaxMemoryPercent = cfg.MaxMemoryPercent
	tel.MaxCPUPercent = cfg.MaxCPUPercent
	tel.MaxDiskPercent = cfg.MaxDiskPercent
	if govName := d.Scheduler.GovernorName(); govName != "" && govName != "none" {
		tel.Governor = govName
	}
	if sharedFree := d.Scheduler.GovernorSharedDiskFree(); sharedFree > 0 && (tel.DiskFreeBytes == 0 || sharedFree < tel.DiskFreeBytes) {
		tel.DiskFreeBytes = sharedFree
	}
	tel.Pressure = ps.Level
	tel.LadderRung = ps.LadderRung
	tel.ActiveJobs = ps.ActiveJobs
	tel.QueuedJobs = ps.QueuedJobs
	hostName, _ := os.Hostname()
	seq, headID := d.Audit.Head()
	fsView := d.Scheduler.FairShareFor(access.Peer.Tenant)
	fsView.DiskUsedBytes, fsView.DiskQuotaBytes = d.Scheduler.Storage().UsageFor(access)
	qStats := d.Scheduler.QueueStats()

	updState, updErr := d.updater.snapshot()
	canUpdate := access.RequireCapability(protocol.CapSelfUpdate) == nil || access.RequireCapability(protocol.CapDrain) == nil
	info := protocol.NodeInfo{
		FollowHostRelease: cfg.FollowsHostRelease() && canUpdate,
		NodeID:            cfg.NodeID,
		Name:              cfg.Name,
		Version:           BuildVersion,
		Channel:           cfg.UpdateChannel,
		WireVersion:       protocol.WireVersion,
		Fingerprint:       d.Store.FP,
		Profile:           cfg.Profile,
		AuditMode:         cfg.AuditMode,
		OS:                sys.OSName(),
		Arch:              sys.ArchName(),
		Hostname:          hostName,
		Capabilities:      access.Peer.Capabilities,
		AllowedRoots:      access.AllowedRoots,
		DefaultRoot:       access.DefaultRoot,
		Telemetry:         tel,
		Toolchains:        d.toolchains,
		FairShare:         &fsView,
		QueueStats:        &qStats,
		AuditHeadSeq:      seq,
		AuditHeadID:       headID,
		Power:             ps.Power.NodePower(ps.BatteryPaused),
		Draining:          ps.Draining || ps.LocalPaused || ps.BatteryPaused || ps.UpdateDraining,
		UpdateState:       updState,
		UpdateError:       updErr,
		TailscaleKey:      sys.ProbeTailscaleKey(),
		ShellStart:        d.shellStart.Load(),
		ObservedAt:        time.Now().Unix(),
	}
	writeJSON(w, http.StatusOK, info)
}

func (d *NodeDaemon) handleExecStart(w http.ResponseWriter, r *http.Request) {
	access, err := d.accessFor(r)
	if err != nil {
		writeJSONError(w, http.StatusForbidden, err.Error())
		return
	}
	var req protocol.ExecStartRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid exec request JSON")
		return
	}
	snap, err := d.Scheduler.Submit(access, req)
	if err != nil {
		code := http.StatusBadRequest
		if errors.Is(err, sched.ErrStorageQuotaExceeded) {
			code = http.StatusInsufficientStorage
		} else if strings.Contains(err.Error(), "capability \"exec\"") || strings.Contains(err.Error(), "not granted") {
			code = http.StatusForbidden
		}
		writeJSONError(w, code, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (d *NodeDaemon) handleExecWait(w http.ResponseWriter, r *http.Request) {
	access, err := d.accessFor(r)
	if err != nil {
		writeJSONError(w, http.StatusForbidden, err.Error())
		return
	}
	var req protocol.ExecWaitRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid wait request JSON")
		return
	}
	resp, err := d.Scheduler.Wait(r.Context(), access.Peer.Tenant, req)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func (d *NodeDaemon) handleExecList(w http.ResponseWriter, r *http.Request) {
	access, err := d.accessFor(r)
	if err != nil {
		writeJSONError(w, http.StatusForbidden, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"jobs": d.Scheduler.List(access.Peer.Tenant),
	})
}

func (d *NodeDaemon) handleExecCancel(w http.ResponseWriter, r *http.Request) {
	access, err := d.accessFor(r)
	if err != nil {
		writeJSONError(w, http.StatusForbidden, err.Error())
		return
	}
	var req struct {
		JobID string `json:"jobId"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&req); err != nil || req.JobID == "" {
		writeJSONError(w, http.StatusBadRequest, "jobId is required")
		return
	}
	snap, err := d.Scheduler.Cancel(access.Peer.Tenant, req.JobID)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (d *NodeDaemon) handleFS(w http.ResponseWriter, r *http.Request) {
	access, err := d.accessFor(r)
	if err != nil {
		writeJSONError(w, http.StatusForbidden, err.Error())
		return
	}
	var req protocol.FSRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 8<<20)).Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid fs request JSON")
		return
	}
	var incomingBytes int64
	if req.Action == "write" || req.Action == "edit" || req.Action == "mkdir" {
		if req.Action == "write" {
			incomingBytes = int64(len(req.Content))
		} else if req.Action == "edit" && len(req.NewText) > len(req.OldText) {
			incomingBytes = int64(len(req.NewText) - len(req.OldText))
		}
		if err := d.Scheduler.Storage().CheckAdmission(access, incomingBytes, "fs."+req.Action); err != nil {
			writeJSONError(w, http.StatusInsufficientStorage, err.Error())
			return
		}
	}
	resp, err := d.FS.Execute(access, req)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}
	if incomingBytes > 0 {
		d.Scheduler.Storage().RecordWrite(access.Peer.Tenant, incomingBytes)
	}
	writeJSON(w, http.StatusOK, resp)
}

func (d *NodeDaemon) handleTransferInit(w http.ResponseWriter, r *http.Request) {
	access, err := d.accessFor(r)
	if err != nil {
		writeJSONError(w, http.StatusForbidden, err.Error())
		return
	}
	if d.Scheduler.IsUpdateDraining() {
		writeJSONError(w, http.StatusServiceUnavailable, "node is draining for maintenance or update")
		return
	}
	var req protocol.TransferInitRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid transfer init JSON")
		return
	}
	if req.Direction == "push" {
		if err := d.Scheduler.Storage().CheckAdmission(access, req.TotalBytes, "transfer.push"); err != nil {
			writeJSONError(w, http.StatusInsufficientStorage, err.Error())
			return
		}
	}
	st, err := d.Transfers.Init(access, req)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (d *NodeDaemon) handleTransferWriteChunk(w http.ResponseWriter, r *http.Request) {
	access, err := d.accessFor(r)
	if err != nil {
		writeJSONError(w, http.StatusForbidden, err.Error())
		return
	}
	id, action := parseTransferPath(r.URL.Path)
	if id == "" || action != "chunk" {
		writeJSONError(w, http.StatusNotFound, "unknown transfer route")
		return
	}
	offset, err := strconv.ParseInt(r.URL.Query().Get("offset"), 10, 64)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid offset")
		return
	}
	d.activeTransfers.Add(1)
	defer d.activeTransfers.Add(-1)
	st, err := d.Transfers.WriteChunk(access.Peer.Tenant, id, offset, r.Body)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (d *NodeDaemon) handleTransferComplete(w http.ResponseWriter, r *http.Request) {
	access, err := d.accessFor(r)
	if err != nil {
		writeJSONError(w, http.StatusForbidden, err.Error())
		return
	}
	id, action := parseTransferPath(r.URL.Path)
	if id == "" || action != "complete" {
		writeJSONError(w, http.StatusNotFound, "unknown transfer route")
		return
	}
	d.activeTransfers.Add(1)
	defer d.activeTransfers.Add(-1)
	st, err := d.Transfers.CompletePush(access, id)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}
	if st.TotalBytes > 0 {
		d.Scheduler.Storage().RecordWrite(access.Peer.Tenant, st.TotalBytes)
	}
	writeJSON(w, http.StatusOK, st)
}

func (d *NodeDaemon) handleTransferGet(w http.ResponseWriter, r *http.Request) {
	access, err := d.accessFor(r)
	if err != nil {
		writeJSONError(w, http.StatusForbidden, err.Error())
		return
	}
	id, action := parseTransferPath(r.URL.Path)
	if id == "" {
		writeJSONError(w, http.StatusNotFound, "unknown transfer route")
		return
	}
	if action == "status" {
		st, err := d.Transfers.Status(access.Peer.Tenant, id)
		if err != nil {
			writeJSONError(w, http.StatusNotFound, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, st)
		return
	}
	if action == "chunk" {
		d.activeTransfers.Add(1)
		defer d.activeTransfers.Add(-1)
		offset, err := strconv.ParseInt(r.URL.Query().Get("offset"), 10, 64)
		if err != nil {
			writeJSONError(w, http.StatusBadRequest, "invalid offset")
			return
		}
		length, _ := strconv.ParseInt(r.URL.Query().Get("length"), 10, 64)
		var buf bytes.Buffer
		if _, err := d.Transfers.ReadChunk(access, id, offset, length, &buf); err != nil {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Length", strconv.Itoa(buf.Len()))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(buf.Bytes())
		return
	}
	writeJSONError(w, http.StatusNotFound, "unknown transfer route")
}

func (d *NodeDaemon) handleAuditEvents(w http.ResponseWriter, r *http.Request) {
	if _, err := d.accessFor(r); err != nil {
		writeJSONError(w, http.StatusForbidden, err.Error())
		return
	}
	after, _ := strconv.ParseUint(r.URL.Query().Get("after"), 10, 64)
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	events, err := d.Audit.ReadRange(after, limit)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, err.Error())
		return
	}
	seq, headID := d.Audit.Head()
	writeJSON(w, http.StatusOK, map[string]any{
		"headSeq": seq,
		"headId":  headID,
		"events":  events,
	})
}

func (d *NodeDaemon) handleDrain(w http.ResponseWriter, r *http.Request) {
	access, err := d.accessFor(r)
	if err != nil {
		writeJSONError(w, http.StatusForbidden, err.Error())
		return
	}
	if err := access.RequireCapability(protocol.CapDrain); err != nil {
		if access.Profile != protocol.ProfileFullUser {
			writeJSONError(w, http.StatusForbidden, err.Error())
			return
		}
	}
	var req struct {
		Draining bool `json:"draining"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid json")
		return
	}
	d.Scheduler.SetDraining(req.Draining)
	writeJSON(w, http.StatusOK, d.Scheduler.PressureStatus())
}

// registerPeerWitnesses attaches live mTLS receipt forwarding to linked Hosts with endpoints.
func (d *NodeDaemon) registerPeerWitnesses() {
	for _, peer := range d.Store.ActivePeers() {
		if peer.Endpoint == "" {
			continue
		}
		tlsCfg, err := d.Store.ClientTLSConfig(peer.Fingerprint, []byte(peer.CertPEM))
		if err != nil {
			continue
		}
		client := &http.Client{
			Transport: &http.Transport{TLSClientConfig: tlsCfg},
			Timeout:   5 * time.Second,
		}
		endpoint := strings.TrimRight(peer.Endpoint, "/")
		if !strings.HasPrefix(endpoint, "https://") {
			endpoint = "https://" + endpoint
		}
		targetURL := endpoint + "/api/nodes/v1/audit/witness"
		d.Audit.RegisterWitness(peer.HostID, func(rc audit.Receipt) error {
			body, err := json.Marshal(rc)
			if err != nil {
				return err
			}
			resp, err := client.Post(targetURL, "application/json", bytes.NewReader(body))
			if err != nil {
				return err
			}
			defer resp.Body.Close()
			if resp.StatusCode < 200 || resp.StatusCode >= 300 {
				return fmt.Errorf("witness returned HTTP %d", resp.StatusCode)
			}
			return nil
		})
	}
}

func parseTransferPath(p string) (id, action string) {
	trimmed := strings.TrimPrefix(p, "/v1/transfer/")
	parts := strings.Split(trimmed, "/")
	if len(parts) != 2 {
		return "", ""
	}
	return parts[0], parts[1]
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeJSONError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}
