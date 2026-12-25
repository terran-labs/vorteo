// Package sched implements the single-user priority job scheduler, memory
// admission, 5-second process-tree accounting, floor-only QoS ladder,
// Tier 1 storage guardrails, rolling ETA stats, and optional HostGovernor bridge.
package sched

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/audit"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/governor"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/identity"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/profile"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/protocol"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/sys"
)

const (
	defaultJobMemMiB      int64 = 512
	defaultSamplePeriod         = 5 * time.Second
	calmStepDownInterval        = 1 * time.Minute
	maxWaitSeconds              = 50
	defaultMaxJobLogBytes int64 = 64 << 20 // 64 MiB per-job log cap
	safeDefaultPath             = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
)

type jobEntry struct {
	mu             sync.Mutex
	snap           protocol.JobSnapshot
	req            protocol.ExecStartRequest
	access         profile.AccessContext
	logPath        string
	pgid           int
	cmd            *exec.Cmd
	lastCPUSec     float64
	startedAt      time.Time
	lastSampleTime time.Time
	cpuCores       float64   // smoothed measured CPU use in cores
	cpuThrottled   bool      // held in efficiency mode by the CPU cap
	cpuThrottledAt time.Time // when the CPU cap last throttled this job
	doneOnce       sync.Once
	doneCh         chan struct{}
	updateCh       chan struct{}
	resultRead     bool // a caller has received the final state and all of the log
}

func (j *jobEntry) closeDone() {
	j.doneOnce.Do(func() {
		close(j.doneCh)
	})
}

type completedSample struct {
	finishedAt int64
	runSec     int64
	memMiB     int64
}

type priorityOp struct {
	pgid       int
	nice       int
	background bool
}

func applyPriorityOps(ops []priorityOp) {
	for _, op := range ops {
		if op.pgid <= 0 {
			continue
		}
		_ = sys.ApplyPriority(op.pgid, op.nice)
		_ = sys.ApplyEfficiencyMode(op.pgid, op.background)
	}
}

type cappedLogWriter struct {
	mu        sync.Mutex
	f         *os.File
	written   int64
	limit     int64
	truncated bool
}

func (w *cappedLogWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.limit <= 0 {
		return w.f.Write(p)
	}
	if w.written >= w.limit {
		return len(p), nil
	}
	rem := w.limit - w.written
	if int64(len(p)) <= rem {
		n, err := w.f.Write(p)
		w.written += int64(n)
		return n, err
	}
	if rem > 0 {
		n, err := w.f.Write(p[:rem])
		w.written += int64(n)
		if err != nil {
			return n, err
		}
	}
	if !w.truncated {
		w.truncated = true
		_, _ = w.f.Write([]byte("\n[vorteo-node: log output truncated at size limit]\n"))
	}
	return len(p), nil
}

// PressureState summarizes the scheduler's current external pressure and ladder rung.
type PressureState struct {
	Level                protocol.PressureLevel `json:"level"`
	LadderRung           int                    `json:"ladderRung"`
	ReservedMemMiB       int64                  `json:"reservedMemoryMiB"`
	AvailableMemMiB      int64                  `json:"availableMemoryMiB"`
	TotalBuildMiB        int64                  `json:"totalBuildMemoryMiB"`
	ActiveJobs           int                    `json:"activeJobs"`
	QueuedJobs           int                    `json:"queuedJobs"`
	PausedJobs           int                    `json:"pausedJobs,omitempty"`
	Draining             bool                   `json:"draining"`
	LocalPaused          bool                   `json:"localPaused,omitempty"`
	UpdateDraining       bool                   `json:"updateDraining,omitempty"`
	BatteryPaused        bool                   `json:"batteryPaused,omitempty"`
	PauseOnBattery       bool                   `json:"pauseOnBattery,omitempty"`
	KeepAwakeOnAC        bool                   `json:"keepAwakeOnAC,omitempty"`
	AwakeAssertionActive bool                   `json:"awakeAssertionActive,omitempty"`
	Power                sys.PowerStatus        `json:"power"`
	WorkerRSSMiB         int64                  `json:"workerRssMiB,omitempty"`
}

// LocalJobSummary describes an active or queued job for the local menu bar companion.
type LocalJobSummary struct {
	JobID      string                 `json:"jobId"`
	Title      string                 `json:"title,omitempty"`
	State      protocol.JobState      `json:"state"`
	Priority   protocol.PriorityClass `json:"priority"`
	Command    string                 `json:"command"`
	HostID     string                 `json:"hostId,omitempty"`
	RSSMiB     int64                  `json:"rssMiB"`
	CPUTimeSec float64                `json:"cpuTimeSec"`
	CreatedAt  int64                  `json:"createdAt"`
	StartedAt  int64                  `json:"startedAt,omitempty"`
}

// Scheduler owns job admission, intra-user priority ordering, floor-only QoS,
// Tier 1 storage guardrails, rolling queue stats, optional HostGovernor coordination,
// and process-group tracking.
type Scheduler struct {
	jobsDir     string
	store       *identity.Store
	auditLog    *audit.Logger
	storage     *StorageGuard
	gov         governor.HostGovernor
	awake       *sys.AwakeController
	sampleTick  time.Duration
	maxLogBytes int64

	mu              sync.Mutex
	jobs            map[string]*jobEntry
	idempotency     map[string]string        // host/tenant+key -> jobID
	inFlightIdem    map[string]chan struct{} // key currently being submitted
	queue           []*jobEntry
	running         []*jobEntry
	completedRing   [64]completedSample
	completedHead   int
	completedCount  int
	totalMemMiB     int64
	machineMemMiB   int64 // physical RAM, the base for Config.MaxMemoryPercent
	cpuCount        int
	reservedOSMiB   int64
	extReservedMiB  int64
	govPoolMiB      int64
	govExtUsedMiB   int64
	govDiskFree     int64
	govQueueDepth   int
	govAIActive     bool
	govVMPressure   protocol.PressureLevel
	pressureLevel   protocol.PressureLevel
	vmPressure      protocol.PressureLevel
	pressureExpires time.Time
	ladderRung      int
	lastCalmAt      time.Time
	draining        bool
	localPaused     bool
	admitting       int
	updateDraining  bool
	intakeClosed    bool // refuses new jobs for a followed update; accepted jobs still run
	batteryPaused   bool
	powerStatus     sys.PowerStatus
	powerProbedAt   time.Time
	powerMu         sync.Mutex // see applyPowerPolicy
	workerRSSMiB    int64
	stopCh          chan struct{}
	now             func() time.Time
	powerFn         func() sys.PowerStatus
}

// New constructs a Scheduler backed by store, audit logger, and configured HostGovernor.
func New(jobsDir string, store *identity.Store, aud *audit.Logger) (*Scheduler, error) {
	if err := os.MkdirAll(jobsDir, 0700); err != nil {
		return nil, err
	}
	cfg := store.Config()
	gov, err := governor.New(governor.Config{
		Kind:        cfg.Governor,
		StatusPath:  cfg.GovernorStatusPath,
		WrapCommand: cfg.GovernorWrapCommand,
		WrapMinMiB:  cfg.GovernorWrapMinMiB,
	})
	if err != nil {
		return nil, err
	}
	tel := sys.CollectTelemetry(jobsDir)
	totalMem := cfg.MaxMemoryMiB
	if totalMem <= 0 {
		totalMem = tel.TotalMemoryMiB
	}
	if totalMem <= 0 {
		totalMem = 8192
	}
	reservedOS := cfg.ReservedOSMiB
	if reservedOS <= 0 {
		reservedOS = min(16384, totalMem/8)
	}
	return &Scheduler{
		jobsDir:       jobsDir,
		store:         store,
		auditLog:      aud,
		storage:       NewStorageGuard(store.Root, store, aud),
		gov:           gov,
		awake:         sys.NewAwakeController(),
		sampleTick:    defaultSamplePeriod,
		maxLogBytes:   defaultMaxJobLogBytes,
		jobs:          make(map[string]*jobEntry),
		idempotency:   make(map[string]string),
		inFlightIdem:  make(map[string]chan struct{}),
		totalMemMiB:   totalMem,
		machineMemMiB: max(tel.TotalMemoryMiB, totalMem),
		cpuCount:      max(tel.CPUCores, 1),
		reservedOSMiB: reservedOS,
		pressureLevel: protocol.PressureGreen,
		vmPressure:    protocol.PressureGreen,
		lastCalmAt:    time.Now(),
		stopCh:        make(chan struct{}),
		now:           time.Now,
		powerStatus:   sys.PowerStatus{Unknown: true, BatteryPercent: -1},
		powerFn:       sys.CollectPowerStatus,
	}, nil
}

// SetPowerSourceFunc overrides power-source detection (primarily for testing).
func (s *Scheduler) SetPowerSourceFunc(fn func() sys.PowerStatus) {
	s.mu.Lock()
	if fn != nil {
		s.powerFn = fn
		// The next reading must come from the new source, not the cache.
		s.powerProbedAt = time.Time{}
	}
	s.mu.Unlock()
}

// AwakeAssertionPID returns the PID of the active macOS caffeinate helper, or 0 if inactive.
func (s *Scheduler) AwakeAssertionPID() int {
	if s.awake == nil {
		return 0
	}
	return s.awake.PID()
}

// RefreshPowerPolicy probes the power source, re-evaluates battery pause policy immediately and
// dispatches if unblocked.
func (s *Scheduler) RefreshPowerPolicy() (sys.PowerStatus, bool) {
	return s.applyPowerPolicy(true)
}

// PowerPolicy re-evaluates battery pause policy against the current config using the power
// reading the maintenance loop already took, so a status poll every two seconds does not spawn a
// power probe of its own. It probes only when no reading is recent (before the loop starts, or
// after the power source function was replaced).
func (s *Scheduler) PowerPolicy() (sys.PowerStatus, bool) {
	s.mu.Lock()
	fresh := !s.powerProbedAt.IsZero() && s.now().Sub(s.powerProbedAt) <= 2*s.sampleTick
	s.mu.Unlock()
	return s.applyPowerPolicy(!fresh)
}

// applyPowerPolicy is the only place the battery pause and the keep-awake assertion are decided.
// powerMu makes each decision whole: the probe (when asked for), the stored reading, the pause
// flag and the keep-awake change happen in one order for every caller, so a status poll can
// never put back an older reading or act on one after a newer reading arrived. Without a probe
// it only re-applies the config to the reading already stored and never writes that reading.
//
// A failed or timed-out probe keeps the previous reading, so a slow `pmset` on a loaded laptop
// never releases a battery pause or starts keep-awake. Before the first successful probe the
// source is unknown and the existing startup policy applies.
func (s *Scheduler) applyPowerPolicy(probe bool) (sys.PowerStatus, bool) {
	s.powerMu.Lock()
	if probe {
		s.mu.Lock()
		fn := s.powerFn
		s.mu.Unlock()
		probed := sys.PowerStatus{BatteryPercent: -1, Unknown: fn == nil}
		if fn != nil {
			probed = fn()
		}
		s.mu.Lock()
		if probed.Unknown {
			s.powerStatus.Unknown = true
		} else {
			s.powerStatus = probed
		}
		s.powerProbedAt = s.now()
		s.mu.Unlock()
	}
	cfg := s.store.Config()
	s.mu.Lock()
	power := s.powerStatus
	nextBatteryPaused := cfg.PauseOnBattery && power.OnBattery
	prev := s.batteryPaused
	s.batteryPaused = nextBatteryPaused
	s.mu.Unlock()
	if s.awake != nil {
		s.awake.SetActive(cfg.KeepAwakeOnAC && !power.OnBattery)
	}
	s.powerMu.Unlock()
	if prev && !nextBatteryPaused {
		s.dispatch()
	}
	return power, nextBatteryPaused
}

// SetGovernor overrides the active HostGovernor (primarily for testing).
func (s *Scheduler) SetGovernor(g governor.HostGovernor) {
	s.mu.Lock()
	if g != nil {
		s.gov = g
	}
	s.mu.Unlock()
}

// GovernorName returns the active HostGovernor identifier ("none", "steward", ...).
func (s *Scheduler) GovernorName() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.gov == nil {
		return "none"
	}
	return s.gov.Name()
}

// GovernorSharedDiskFree returns the latest shared-volume free bytes reported
// by the active HostGovernor (0 if none or unavailable).
func (s *Scheduler) GovernorSharedDiskFree() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.govDiskFree
}

// Storage returns the scheduler's Tier 1 storage guardrail manager.
func (s *Scheduler) Storage() *StorageGuard {
	return s.storage
}

// Start launches the background 5-second resource sampler and ladder step-down loop.
func (s *Scheduler) Start(ctx context.Context) {
	s.RefreshPowerPolicy()
	go func() {
		ticker := time.NewTicker(s.sampleTick)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-s.stopCh:
				return
			case <-ticker.C:
				s.sampleAndMaintain()
			}
		}
	}()
}

// Stop stops background monitoring loops and releases any sleep assertion.
func (s *Scheduler) Stop() {
	if s.awake != nil {
		s.awake.SetActive(false)
	}
	select {
	case <-s.stopCh:
	default:
		close(s.stopCh)
	}
}

// SetDraining pauses admitting new queued jobs while allowing active jobs to finish.
// Used by remote Hosts with the drain capability; cannot clear a local owner pause.
func (s *Scheduler) SetDraining(drain bool) {
	s.mu.Lock()
	s.draining = drain
	s.mu.Unlock()
	if !drain {
		s.dispatch()
	}
}

// SetLocalPaused toggles a local owner pause from the private control socket.
// Remote Hosts calling SetDraining cannot clear this flag.
func (s *Scheduler) SetLocalPaused(paused bool) {
	s.mu.Lock()
	s.localPaused = paused
	s.mu.Unlock()
	if !paused {
		s.dispatch()
	}
}

// resultGrace is how long an automatic update leaves a finished job's result to be read.
const resultGrace = 10 * time.Minute

// resultsOutstandingLocked reports whether a restart would lose a result somebody may still
// ask for. Job records live in memory only, so a caller that has not read one could never
// learn that its job finished, and would run it again.
func (s *Scheduler) resultsOutstandingLocked() bool {
	oldest := s.now().Add(-resultGrace).Unix()
	for _, entry := range s.jobs {
		entry.mu.Lock()
		finishedAt, read := entry.snap.FinishedAt, entry.resultRead
		entry.mu.Unlock()
		// Zero is a job that has left the running list but has not recorded its end yet.
		if finishedAt == 0 || (!read && finishedAt > oldest) {
			return true
		}
	}
	return false
}

// BeginIdleUpdate closes admission atomically with the idle check.
// An automatic restart must never strand a queued job, an admission
// between its initial checks and its signed submission, or an unread result.
func (s *Scheduler) BeginIdleUpdate() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.draining || s.localPaused || s.batteryPaused || s.updateDraining ||
		len(s.queue) != 0 || len(s.running) != 0 || s.admitting != 0 ||
		s.resultsOutstandingLocked() {
		return false
	}
	s.updateDraining = true
	return true
}

// CloseIntakeForUpdate refuses new jobs while running and queued ones finish, so a busy
// Node reaches the idle moment BeginIdleUpdate needs. Unlike the other drains it keeps
// dispatching the queue. It refuses where the queue cannot empty: the owner, a Host or
// the battery has paused it.
func (s *Scheduler) CloseIntakeForUpdate() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.draining || s.localPaused || s.batteryPaused || s.updateDraining || s.intakeClosed {
		return false
	}
	s.intakeClosed = true
	return true
}

// QueueHeld reports whether the owner, a Host or the battery has paused the queue.
func (s *Scheduler) QueueHeld() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.draining || s.localPaused || s.batteryPaused
}

// ReopenIntake accepts new jobs again after CloseIntakeForUpdate.
func (s *Scheduler) ReopenIntake() {
	s.mu.Lock()
	s.intakeClosed = false
	s.mu.Unlock()
}

// SetUpdateDraining temporarily pauses new job admission while a self-update drains
// active jobs. Kept separate from SetDraining so releasing it never clears a Host drain.
func (s *Scheduler) SetUpdateDraining(draining bool) {
	s.mu.Lock()
	s.updateDraining = draining
	s.mu.Unlock()
	if !draining {
		s.dispatch()
	}
}

// IsUpdateDraining reports whether the scheduler is currently draining for a self-update.
func (s *Scheduler) IsUpdateDraining() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.updateDraining
}

// ActiveCount returns the number of currently running or paused jobs.
func (s *Scheduler) ActiveCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.running)
}

// ApplyPressure processes an external pressure/reservation update (e.g. from oMLX).
func (s *Scheduler) ApplyPressure(u PressureUpdate) error {
	switch u.Level {
	case "", protocol.PressureGreen, protocol.PressureDegraded, protocol.PressureCritical:
	default:
		return fmt.Errorf("invalid pressure level %q", u.Level)
	}
	if u.ReservedMemMiB != nil && *u.ReservedMemMiB < 0 {
		return errors.New("reservedMemoryMiB must be non-negative")
	}
	s.mu.Lock()
	if u.ReservedMemMiB != nil {
		s.extReservedMiB = *u.ReservedMemMiB
	}
	ttlSec := u.TTLSeconds
	if ttlSec <= 0 {
		ttlSec = 120
	}
	if ttlSec > MaxPressureTTLSeconds {
		ttlSec = MaxPressureTTLSeconds
	}
	ttl := time.Duration(ttlSec) * time.Second
	if u.Level != "" || u.ReservedMemMiB != nil {
		s.pressureExpires = s.now().Add(ttl)
	}
	if u.Level != "" {
		s.pressureLevel = u.Level
		switch u.Level {
		case protocol.PressureDegraded:
			if s.ladderRung < 1 {
				s.ladderRung = 1
			} else if s.ladderRung < 2 {
				s.ladderRung = 2
			}
		case protocol.PressureCritical:
			s.ladderRung = 3
		case protocol.PressureGreen:
			s.lastCalmAt = s.now()
		}
	}
	prioOps := s.applyLadderLocked()
	s.mu.Unlock()
	applyPriorityOps(prioOps)
	return nil
}

// QueueStats computes privacy-preserving rolling queue drain metrics from the
// fixed 64-entry completion ring buffer (<1 us, zero peer command/identity leaks).
func (s *Scheduler) QueueStats() protocol.QueueStatsSnapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	nowUnix := s.now().Unix()
	oneHourAgo := nowUnix - 3600
	dayAgo := nowUnix - 86400

	var stats protocol.QueueStatsSnapshot
	stats.TotalQueued = len(s.queue)

	var durations [64]int64
	nDur := 0
	for i := 0; i < s.completedCount; i++ {
		sample := s.completedRing[i]
		if sample.finishedAt >= oneHourAgo {
			stats.Completed1h++
			stats.MemGiBCompleted1h += float64(sample.memMiB) / 1024.0
		}
		if sample.finishedAt >= dayAgo && sample.runSec > 0 {
			durations[nDur] = sample.runSec
			nDur++
		}
	}
	if nDur > 0 {
		slice := durations[:nDur]
		sort.Slice(slice, func(i, j int) bool { return slice[i] < slice[j] })
		stats.MedianRunSec24h = slice[nDur/2]
		p90Idx := (nDur*9 - 1) / 10
		if p90Idx < 0 {
			p90Idx = 0
		}
		if p90Idx >= nDur {
			p90Idx = nDur - 1
		}
		stats.P90RunSec24h = slice[p90Idx]
	}
	return stats
}

func (s *Scheduler) effectivePressureLocked() protocol.PressureLevel {
	level := s.pressureLevel
	if level == "" {
		level = protocol.PressureGreen
	}
	if s.govAIActive && level == protocol.PressureGreen {
		level = protocol.PressureDegraded
	}
	for _, p := range []protocol.PressureLevel{s.vmPressure, s.govVMPressure} {
		if p == protocol.PressureCritical {
			return protocol.PressureCritical
		}
		if p == protocol.PressureDegraded && level == protocol.PressureGreen {
			level = protocol.PressureDegraded
		}
	}
	return level
}

// PressureStatus returns current reservation, pressure level, ladder rung, and queue depth.
func (s *Scheduler) PressureStatus() PressureState {
	cfg := s.store.Config()
	s.mu.Lock()
	defer s.mu.Unlock()
	pausedJobs := 0
	var rssSum int64
	for _, j := range s.running {
		j.mu.Lock()
		if j.snap.State == protocol.JobPaused {
			pausedJobs++
		}
		rssSum += j.snap.MeasuredRSSMiB
		j.mu.Unlock()
	}
	if rssSum == 0 {
		rssSum = s.workerRSSMiB
	}
	return PressureState{
		Level:                s.effectivePressureLocked(),
		LadderRung:           s.ladderRung,
		ReservedMemMiB:       s.reservedOSMiB + s.extReservedMiB + s.govExtUsedMiB,
		AvailableMemMiB:      s.freeBuildMemLocked(),
		TotalBuildMiB:        s.buildPoolMemLocked(),
		ActiveJobs:           len(s.running),
		QueuedJobs:           len(s.queue),
		PausedJobs:           pausedJobs,
		Draining:             s.draining,
		LocalPaused:          s.localPaused,
		UpdateDraining:       s.updateDraining || s.intakeClosed,
		BatteryPaused:        s.batteryPaused,
		PauseOnBattery:       cfg.PauseOnBattery,
		KeepAwakeOnAC:        cfg.KeepAwakeOnAC,
		AwakeAssertionActive: s.awake != nil && s.awake.Active(),
		Power:                s.powerStatus,
		WorkerRSSMiB:         rssSum,
	}
}

// LocalJobs returns safe summaries of currently active and queued jobs for local inspection.
func (s *Scheduler) LocalJobs() []LocalJobSummary {
	s.mu.Lock()
	runningCopy := append([]*jobEntry(nil), s.running...)
	queueCopy := append([]*jobEntry(nil), s.queue...)
	s.mu.Unlock()

	summarize := func(j *jobEntry) LocalJobSummary {
		j.mu.Lock()
		snap := j.snap
		cmd := strings.TrimSpace(j.req.Command)
		j.mu.Unlock()
		if len(cmd) > 80 {
			cmd = strings.ToValidUTF8(cmd[:77], "") + "..."
		}
		return LocalJobSummary{
			JobID:      snap.JobID,
			Title:      snap.Title,
			State:      snap.State,
			Priority:   snap.Priority,
			Command:    cmd,
			HostID:     snap.HostID,
			RSSMiB:     snap.MeasuredRSSMiB,
			CPUTimeSec: snap.CPUTimeSec,
			CreatedAt:  snap.CreatedAt,
			StartedAt:  snap.StartedAt,
		}
	}
	out := make([]LocalJobSummary, 0, len(runningCopy)+len(queueCopy))
	for _, j := range runningCopy {
		out = append(out, summarize(j))
	}
	for _, j := range queueCopy {
		out = append(out, summarize(j))
	}
	return out
}

// FairShareFor returns live queue posture and storage standing for status reporting.
func (s *Scheduler) FairShareFor(tenant string) protocol.FairShareView {
	s.mu.Lock()
	runningCopy := append([]*jobEntry(nil), s.running...)
	queueCopy := append([]*jobEntry(nil), s.queue...)
	s.mu.Unlock()

	view := protocol.FairShareView{
		Tenant:        tenant,
		ShareFraction: 1.0,
	}
	for _, j := range runningCopy {
		j.mu.Lock()
		match := j.snap.Tenant == tenant
		borrowed := j.snap.Borrowed
		paused := j.snap.State == protocol.JobPaused
		j.mu.Unlock()
		if !match {
			continue
		}
		view.ActiveJobs++
		if borrowed {
			view.BorrowedJobs++
		}
		if paused {
			view.PausedJobs++
		}
	}
	for _, j := range queueCopy {
		j.mu.Lock()
		match := j.snap.Tenant == tenant
		j.mu.Unlock()
		if match {
			view.QueuedJobs++
		}
	}
	return view
}

// Submit validates, audits, enqueues, and dispatches a managed job.
func (s *Scheduler) Submit(access profile.AccessContext, req protocol.ExecStartRequest) (protocol.JobSnapshot, error) {
	if err := access.RequireCapability(protocol.CapExec); err != nil {
		if s.auditLog != nil {
			_, _ = s.auditLog.Append(audit.Event{
				Action:         "exec.submit",
				Decision:       "denied",
				Reason:         err.Error(),
				HostID:         access.Peer.HostID,
				Tenant:         access.Peer.Tenant,
				WorkspaceID:    req.Attribution.WorkspaceID,
				AgentID:        req.Attribution.AgentID,
				ThreadID:       req.Attribution.ThreadID,
				RequestID:      req.Attribution.RequestID,
				Path:           req.Cwd,
				CommandSummary: req.Command,
			})
		}
		return protocol.JobSnapshot{}, err
	}
	if strings.TrimSpace(req.Command) == "" && len(req.Argv) == 0 {
		return protocol.JobSnapshot{}, errors.New("command or argv is required")
	}
	if req.Priority == "" {
		req.Priority = protocol.PriorityNormal
	}
	if !req.Priority.Valid() {
		return protocol.JobSnapshot{}, fmt.Errorf("invalid priority %q", req.Priority)
	}
	cwd, err := access.ResolvePath(req.Cwd)
	if err != nil {
		return protocol.JobSnapshot{}, err
	}
	req.Cwd = cwd
	req.Title = protocol.SanitizeJobTitle(req.Title)
	if req.EstimatedSec < 0 {
		req.EstimatedSec = 0
	}
	if req.EstimatedSec > 86400 {
		req.EstimatedSec = 86400
	}
	if err := s.storage.CheckAdmission(access, 0, "exec.start"); err != nil {
		return protocol.JobSnapshot{}, err
	}
	if req.MemoryMiB <= 0 {
		req.MemoryMiB = defaultJobMemMiB
	}
	for k, v := range req.Env {
		if k == "" || strings.ContainsRune(k, '=') || strings.ContainsRune(k, 0) || strings.ContainsRune(v, 0) {
			return protocol.JobSnapshot{}, errors.New("invalid environment variable key or value")
		}
	}

	tenant := access.Peer.Tenant
	idemKey := ""
	if req.IdempotencyKey != "" {
		idemKey = tenant + ":" + req.IdempotencyKey
	}

	var inFlightCh chan struct{}
	for {
		s.mu.Lock()
		if idemKey != "" {
			if existingID, ok := s.idempotency[idemKey]; ok {
				if existing, ok := s.jobs[existingID]; ok {
					existing.mu.Lock()
					snap := existing.snap
					existing.mu.Unlock()
					s.mu.Unlock()
					return snap, nil
				}
			}
			if waitCh, pending := s.inFlightIdem[idemKey]; pending {
				s.mu.Unlock()
				<-waitCh
				continue
			}
		}
		if s.draining || s.updateDraining || s.intakeClosed {
			s.mu.Unlock()
			return protocol.JobSnapshot{}, errors.New("node is draining for maintenance or update")
		}
		poolMem := s.buildPoolMemLocked()
		if req.MemoryMiB > poolMem && poolMem > 0 {
			s.mu.Unlock()
			return protocol.JobSnapshot{}, fmt.Errorf("requested memory %d MiB exceeds node compute pool %d MiB", req.MemoryMiB, poolMem)
		}
		if idemKey != "" {
			inFlightCh = make(chan struct{})
			s.inFlightIdem[idemKey] = inFlightCh
		}
		s.admitting++
		s.mu.Unlock()
		break
	}
	defer func() {
		s.mu.Lock()
		s.admitting--
		s.mu.Unlock()
	}()
	if inFlightCh != nil {
		defer func() {
			s.mu.Lock()
			if cur, ok := s.inFlightIdem[idemKey]; ok && cur == inFlightCh {
				delete(s.inFlightIdem, idemKey)
				close(inFlightCh)
			}
			s.mu.Unlock()
		}()
	}

	jobID, err := identity.RandomHex(8)
	if err != nil {
		return protocol.JobSnapshot{}, err
	}
	jobID = "job_" + jobID

	// Record audit intent BEFORE admitting the job (fail-closed in strict mode).
	cmdSummary := req.Command
	if cmdSummary == "" {
		cmdSummary = strings.Join(req.Argv, " ")
	}
	if len(cmdSummary) > 240 {
		cmdSummary = strings.ToValidUTF8(cmdSummary[:240], "") + "..."
	}
	cmdHash := sha256.Sum256([]byte(cmdSummary))
	submitMeta := map[string]string{
		"priority": string(req.Priority),
		"memMiB":   fmt.Sprintf("%d", req.MemoryMiB),
	}
	if req.Title != "" {
		submitMeta["title"] = req.Title
	}
	if _, err := s.auditLog.Append(audit.Event{
		Action:         "exec.submit",
		Decision:       "allowed",
		HostID:         access.Peer.HostID,
		Tenant:         tenant,
		WorkspaceID:    req.Attribution.WorkspaceID,
		AgentID:        req.Attribution.AgentID,
		ThreadID:       req.Attribution.ThreadID,
		RequestID:      req.Attribution.RequestID,
		JobID:          jobID,
		Path:           cwd,
		ExecutableHash: hex.EncodeToString(cmdHash[:]),
		CommandSummary: cmdSummary,
		Metadata:       submitMeta,
	}); err != nil {
		return protocol.JobSnapshot{}, fmt.Errorf("audit refused exec submission: %w", err)
	}

	logPath := filepath.Join(s.jobsDir, jobID+".log")
	if err := os.WriteFile(logPath, nil, 0600); err != nil {
		return protocol.JobSnapshot{}, err
	}

	entry := &jobEntry{
		snap: protocol.JobSnapshot{
			JobID:          jobID,
			IdempotencyKey: req.IdempotencyKey,
			Title:          req.Title,
			Tenant:         tenant,
			HostID:         access.Peer.HostID,
			Cwd:            cwd,
			State:          protocol.JobQueued,
			Priority:       req.Priority,
			MemoryMiB:      req.MemoryMiB,
			EstimatedSec:   req.EstimatedSec,
			CreatedAt:      s.now().Unix(),
		},
		req:      req,
		access:   access,
		logPath:  logPath,
		doneCh:   make(chan struct{}),
		updateCh: make(chan struct{}, 1),
	}

	s.mu.Lock()
	s.jobs[jobID] = entry
	if idemKey != "" {
		s.idempotency[idemKey] = jobID
		if cur, ok := s.inFlightIdem[idemKey]; ok && cur == inFlightCh {
			delete(s.inFlightIdem, idemKey)
			close(inFlightCh)
		}
	}
	s.queue = append(s.queue, entry)
	s.mu.Unlock()

	s.dispatch()

	return s.enrichedSnapshot(entry), nil
}

// Get returns the current snapshot of jobID, enforcing tenant ownership.
func (s *Scheduler) Get(tenant, jobID string) (protocol.JobSnapshot, error) {
	entry, err := s.lookupForTenant(tenant, jobID)
	if err != nil {
		return protocol.JobSnapshot{}, err
	}
	return s.enrichedSnapshot(entry), nil
}

// List returns all jobs owned by tenant, newest first.
func (s *Scheduler) List(tenant string) []protocol.JobSnapshot {
	s.mu.Lock()
	entries := make([]*jobEntry, 0, len(s.jobs))
	for _, j := range s.jobs {
		if tenant == "" || j.snap.Tenant == tenant {
			entries = append(entries, j)
		}
	}
	positions := s.computeQueuePositionsLocked()
	nowUnix := s.now().Unix()
	s.mu.Unlock()
	out := make([]protocol.JobSnapshot, 0, len(entries))
	for _, j := range entries {
		j.mu.Lock()
		snap := j.snap
		j.mu.Unlock()
		applyDerivedFields(&snap, positions, nowUnix)
		out = append(out, snap)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt > out[j].CreatedAt })
	return out
}

type queuePosInfo struct {
	overall   int
	tenantPos int
	aheadMem  int64
}

func priorityRank(p protocol.PriorityClass) int {
	switch p {
	case protocol.PriorityUrgent:
		return 0
	case protocol.PriorityNormal:
		return 1
	default:
		return 2
	}
}

func (s *Scheduler) computeQueuePositionsLocked() map[string]queuePosInfo {
	if len(s.queue) == 0 {
		return nil
	}
	activeUrgent := false
	for _, r := range s.running {
		if r.snap.Priority == protocol.PriorityUrgent {
			activeUrgent = true
			break
		}
	}
	ordered := append([]*jobEntry(nil), s.queue...)
	sort.SliceStable(ordered, func(i, j int) bool {
		a, b := ordered[i], ordered[j]
		aUrg := a.snap.Priority == protocol.PriorityUrgent && !activeUrgent
		bUrg := b.snap.Priority == protocol.PriorityUrgent && !activeUrgent
		if aUrg != bUrg {
			return aUrg
		}
		if pa, pb := priorityRank(a.snap.Priority), priorityRank(b.snap.Priority); pa != pb {
			return pa < pb
		}
		if a.req.LocalRank != b.req.LocalRank {
			return a.req.LocalRank < b.req.LocalRank
		}
		return a.snap.CreatedAt < b.snap.CreatedAt
	})

	positions := make(map[string]queuePosInfo, len(ordered))
	tenantCounts := make(map[string]int)
	var aheadMem int64
	for idx, entry := range ordered {
		t := entry.snap.Tenant
		tenantCounts[t]++
		positions[entry.snap.JobID] = queuePosInfo{
			overall:   idx + 1,
			tenantPos: tenantCounts[t],
			aheadMem:  aheadMem,
		}
		aheadMem += entry.snap.MemoryMiB
	}
	return positions
}

func applyDerivedFields(snap *protocol.JobSnapshot, positions map[string]queuePosInfo, nowUnix int64) {
	if snap.State == protocol.JobQueued {
		if pos, ok := positions[snap.JobID]; ok {
			snap.QueuePosition = pos.overall
			snap.TenantQueuePosition = pos.tenantPos
			snap.QueuedAheadMemMiB = pos.aheadMem
		}
		return
	}
	snap.QueuePosition = 0
	snap.TenantQueuePosition = 0
	snap.QueuedAheadMemMiB = 0
	if (snap.State == protocol.JobRunning || snap.State == protocol.JobPaused) && snap.EstimatedSec > 0 && snap.StartedAt > 0 {
		elapsed := int(nowUnix - snap.StartedAt)
		if elapsed < 0 {
			elapsed = 0
		}
		rem := snap.EstimatedSec - elapsed
		if rem < 0 {
			rem = 0
		}
		snap.EstimatedRemainingSec = rem
	}
}

func (s *Scheduler) enrichedSnapshot(entry *jobEntry) protocol.JobSnapshot {
	s.mu.Lock()
	positions := s.computeQueuePositionsLocked()
	nowUnix := s.now().Unix()
	s.mu.Unlock()
	entry.mu.Lock()
	snap := entry.snap
	entry.mu.Unlock()
	applyDerivedFields(&snap, positions, nowUnix)
	return snap
}

// Wait blocks up to req.TimeoutSec (clamped <= 50s) for completion or new log output.
func (s *Scheduler) Wait(ctx context.Context, tenant string, req protocol.ExecWaitRequest) (protocol.ExecWaitResponse, error) {
	entry, err := s.lookupForTenant(tenant, req.JobID)
	if err != nil {
		return protocol.ExecWaitResponse{}, err
	}
	timeout := req.TimeoutSec
	if timeout <= 0 {
		timeout = 30
	}
	if timeout > maxWaitSeconds {
		timeout = maxWaitSeconds
	}
	maxBytes := req.MaxBytes
	if maxBytes <= 0 || maxBytes > 256*1024 {
		maxBytes = 64 * 1024
	}

	readLogs := func() (protocol.ExecWaitResponse, bool) {
		snap := s.enrichedSnapshot(entry)
		entry.mu.Lock()
		logPath := entry.logPath
		entry.mu.Unlock()

		chunk, nextOff, truncated := readLogSlice(logPath, req.LogOffset, maxBytes)
		snap.LogBytes = max(snap.LogBytes, nextOff)
		terminal := snap.State == protocol.JobSucceeded || snap.State == protocol.JobFailed || snap.State == protocol.JobCancelled
		if terminal && snap.FinishedAt != 0 && !truncated && ctx.Err() == nil {
			entry.mu.Lock()
			entry.resultRead = true
			entry.mu.Unlock()
		}
		return protocol.ExecWaitResponse{
			Job:           snap,
			LogChunk:      chunk,
			NextLogOffset: nextOff,
			Truncated:     truncated,
		}, terminal || len(chunk) > 0
	}

	if resp, ready := readLogs(); ready {
		return resp, nil
	}

	timer := time.NewTimer(time.Duration(timeout) * time.Second)
	defer timer.Stop()
	poll := time.NewTicker(250 * time.Millisecond)
	defer poll.Stop()

	for {
		select {
		case <-ctx.Done():
			resp, _ := readLogs()
			return resp, ctx.Err()
		case <-entry.doneCh:
			resp, _ := readLogs()
			return resp, nil
		case <-timer.C:
			resp, _ := readLogs()
			return resp, nil
		case <-poll.C:
			if resp, ready := readLogs(); ready {
				return resp, nil
			}
		}
	}
}

// Cancel terminates a queued or running job owned by tenant.
func (s *Scheduler) Cancel(tenant, jobID string) (protocol.JobSnapshot, error) {
	entry, err := s.lookupForTenant(tenant, jobID)
	if err != nil {
		return protocol.JobSnapshot{}, err
	}

	s.mu.Lock()
	for i, q := range s.queue {
		if q == entry {
			s.queue = append(s.queue[:i], s.queue[i+1:]...)
			entry.mu.Lock()
			entry.snap.State = protocol.JobCancelled
			entry.snap.FinishedAt = s.now().Unix()
			snap := entry.snap
			entry.mu.Unlock()
			entry.closeDone()
			s.mu.Unlock()
			_, _ = s.auditLog.Append(audit.Event{
				Action:      "exec.cancel",
				Decision:    "allowed",
				HostID:      snap.HostID,
				Tenant:      snap.Tenant,
				WorkspaceID: entry.req.Attribution.WorkspaceID,
				AgentID:     entry.req.Attribution.AgentID,
				ThreadID:    entry.req.Attribution.ThreadID,
				RequestID:   entry.req.Attribution.RequestID,
				JobID:       jobID,
				Metadata:    map[string]string{"state": string(snap.State)},
			})
			return snap, nil
		}
	}
	// A completed entry is retained for history. Never signal its former process group.
	if !slices.Contains(s.running, entry) {
		s.mu.Unlock()
		entry.mu.Lock()
		defer entry.mu.Unlock()
		return entry.snap, nil
	}
	event := cancelRunning(entry)
	s.mu.Unlock()
	_, _ = s.auditLog.Append(event)
	entry.mu.Lock()
	snap := entry.snap
	entry.mu.Unlock()
	return snap, nil
}

// CancelLocalRunning only accepts the active job set the owner confirmed. A queued
// submission is never a target, even when it belongs to the same Host.
func (s *Scheduler) CancelLocalRunning(ids []string) error {
	s.mu.Lock()
	events, err := s.cancelLocalRunningLocked(ids)
	s.mu.Unlock()
	for _, event := range events {
		_, _ = s.auditLog.Append(event)
	}
	return err
}

func (s *Scheduler) cancelLocalRunningLocked(ids []string) ([]audit.Event, error) {
	if !s.localPaused {
		return nil, errors.New("pause the job queue before cancelling running jobs")
	}
	changed := errors.New("running jobs changed, review the queue and try again")
	if len(ids) == 0 || len(ids) != len(s.running) {
		return nil, changed
	}
	confirmed := make(map[string]bool, len(ids))
	for _, id := range ids {
		confirmed[id] = true
	}
	for _, entry := range s.running {
		entry.mu.Lock()
		id, state := entry.snap.JobID, entry.snap.State
		entry.mu.Unlock()
		if !confirmed[id] || (state != protocol.JobRunning && state != protocol.JobPaused) {
			return nil, changed
		}
	}
	events := make([]audit.Event, 0, len(ids))
	for _, entry := range s.running {
		event := cancelRunning(entry)
		event.Reason = "local-companion"
		events = append(events, event)
	}
	return events, nil
}

// Called with the scheduler lock held so completion cannot remove the entry mid-request.
func cancelRunning(entry *jobEntry) audit.Event {
	entry.mu.Lock()
	pgid := entry.pgid
	entry.snap.State = protocol.JobCancelled
	snap := entry.snap
	entry.mu.Unlock()

	if pgid > 0 {
		_ = sys.SignalProcessGroup(pgid, syscall.SIGCONT)
		_ = sys.SignalProcessGroup(pgid, syscall.SIGTERM)
		scheduleGuardedKill(pgid, 3*time.Second, entry.doneCh)
	}
	return audit.Event{
		Action:      "exec.cancel",
		Decision:    "allowed",
		HostID:      snap.HostID,
		Tenant:      snap.Tenant,
		WorkspaceID: entry.req.Attribution.WorkspaceID,
		AgentID:     entry.req.Attribution.AgentID,
		ThreadID:    entry.req.Attribution.ThreadID,
		RequestID:   entry.req.Attribution.RequestID,
		JobID:       snap.JobID,
	}
}

func scheduleGuardedKill(pgid int, delay time.Duration, done <-chan struct{}) {
	go func() {
		timer := time.NewTimer(delay)
		defer timer.Stop()
		select {
		case <-done:
			return
		case <-timer.C:
			select {
			case <-done:
				return
			default:
				_ = sys.SignalProcessGroup(pgid, syscall.SIGKILL)
			}
		}
	}()
}

// dispatch admits queued jobs in DRF fair-share order while memory fits.
func (s *Scheduler) dispatch() {
	for {
		s.mu.Lock()
		if s.draining || s.localPaused || s.updateDraining || s.batteryPaused || len(s.queue) == 0 || s.ladderRung >= 3 {
			s.mu.Unlock()
			return
		}
		freeMem := s.freeBuildMemLocked()
		idx, borrowed := s.pickNextQueuedLocked(freeMem)
		if idx < 0 {
			s.mu.Unlock()
			return
		}
		entry := s.queue[idx]
		s.queue = append(s.queue[:idx], s.queue[idx+1:]...)
		entry.mu.Lock()
		entry.snap.State = protocol.JobRunning
		entry.snap.Borrowed = borrowed
		entry.startedAt = s.now()
		entry.snap.StartedAt = entry.startedAt.Unix()
		entry.lastSampleTime = entry.startedAt
		entry.mu.Unlock()
		s.running = append(s.running, entry)
		s.mu.Unlock()

		s.startProcess(entry)
	}
}

// pickNextQueuedLocked implements clean intra-user priority ordering:
//  1. Urgent job waiting? (max 1 active urgent job at a time)
//  2. Priority tier: urgent > normal > background
//  3. LocalRank (lower value runs earlier), then FIFO CreatedAt
//  4. Admit only if MemoryMiB fits freeMem; allow smaller eligible jobs to backfill.
//  5. Under a CPU cap, admit only if the job's cores fit the remaining CPU budget.
func (s *Scheduler) pickNextQueuedLocked(freeMem int64) (int, bool) {
	freeCPU, cpuCapped := s.freeCPUCoresLocked()
	activeUrgent := false
	for _, r := range s.running {
		if r.snap.Priority == protocol.PriorityUrgent {
			activeUrgent = true
			break
		}
	}

	type candidate struct {
		idx    int
		entry  *jobEntry
		urgent bool
	}
	var eligible []candidate
	for i, q := range s.queue {
		if q.snap.MemoryMiB > freeMem {
			continue
		}
		// One job always runs, so a small machine with a low cap is never deadlocked.
		if cpuCapped && len(s.running) > 0 && declaredCores(q.req) > freeCPU {
			continue
		}
		if q.snap.Priority == protocol.PriorityBackground && s.ladderRung >= 2 {
			continue
		}
		isUrgent := q.snap.Priority == protocol.PriorityUrgent && !activeUrgent
		eligible = append(eligible, candidate{
			idx:    i,
			entry:  q,
			urgent: isUrgent,
		})
	}
	if len(eligible) == 0 {
		return -1, false
	}

	sort.SliceStable(eligible, func(i, j int) bool {
		a, b := eligible[i], eligible[j]
		if a.urgent != b.urgent {
			return a.urgent
		}
		if pa, pb := priorityRank(a.entry.snap.Priority), priorityRank(b.entry.snap.Priority); pa != pb {
			return pa < pb
		}
		if a.entry.req.LocalRank != b.entry.req.LocalRank {
			return a.entry.req.LocalRank < b.entry.req.LocalRank
		}
		return a.entry.snap.CreatedAt < b.entry.snap.CreatedAt
	})
	return eligible[0].idx, false
}

func (s *Scheduler) startProcess(entry *jobEntry) {
	entry.mu.Lock()
	if entry.snap.State == protocol.JobCancelled {
		entry.mu.Unlock()
		s.finishJob(entry, -1, 0, errors.New("cancelled before start"))
		return
	}
	entry.mu.Unlock()

	logFile, err := os.OpenFile(entry.logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		s.finishJob(entry, -1, 0, fmt.Errorf("open log: %w", err))
		return
	}
	logWriter := &cappedLogWriter{f: logFile, limit: s.maxLogBytes}

	var argv []string
	if len(entry.req.Argv) > 0 {
		argv = append([]string(nil), entry.req.Argv...)
	} else {
		argv = []string{"/bin/sh", "-c", entry.req.Command}
	}
	s.mu.Lock()
	gov := s.gov
	s.mu.Unlock()
	if gov != nil {
		argv, _ = gov.WrapCommand(entry.req, argv)
	}
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Dir = entry.req.Cwd
	cmd.Stdout = logWriter
	cmd.Stderr = logWriter
	cmd.Env = buildJobEnv(entry.req.Env)
	if budget, capped := s.CPUBudgetCores(); capped {
		// Advisory: build tools can size their parallelism to the owner's CPU cap.
		cmd.Env = append(cmd.Env, fmt.Sprintf("VORTEO_NODE_CPU_LIMIT=%d", max(1, int(budget))))
	}
	sys.ConfigureCommand(cmd)

	// Re-check cancellation right before Start().
	entry.mu.Lock()
	if entry.snap.State == protocol.JobCancelled {
		entry.mu.Unlock()
		logFile.Close()
		s.finishJob(entry, -1, 0, errors.New("cancelled before start"))
		return
	}
	entry.mu.Unlock()

	if err := cmd.Start(); err != nil {
		logFile.Close()
		s.finishJob(entry, -1, 0, err)
		return
	}

	pgid := cmd.Process.Pid
	entry.mu.Lock()
	entry.cmd = cmd
	entry.pgid = pgid
	borrowed := entry.snap.Borrowed
	cancelledDuringStart := entry.snap.State == protocol.JobCancelled
	entry.mu.Unlock()

	if cancelledDuringStart {
		_ = sys.SignalProcessGroup(pgid, syscall.SIGCONT)
		_ = sys.SignalProcessGroup(pgid, syscall.SIGTERM)
		scheduleGuardedKill(pgid, 3*time.Second, entry.doneCh)
	} else {
		// Rung 0: Always run builds below interactive/inference priority.
		nice := 5
		if borrowed || entry.req.Priority == protocol.PriorityBackground {
			nice = 15
		}
		_ = sys.ApplyPriority(pgid, nice)
	}

	// Enforce optional timeout, waking paused jobs with SIGCONT before SIGTERM
	// and gating delayed SIGKILL on entry.doneCh so reaped PIDs are never signaled.
	var timeoutTimer *time.Timer
	if entry.req.TimeoutSec > 0 {
		timeoutTimer = time.AfterFunc(time.Duration(entry.req.TimeoutSec)*time.Second, func() {
			select {
			case <-entry.doneCh:
				return
			default:
			}
			_ = sys.SignalProcessGroup(pgid, syscall.SIGCONT)
			_ = sys.SignalProcessGroup(pgid, syscall.SIGTERM)
			scheduleGuardedKill(pgid, 2*time.Second, entry.doneCh)
		})
	}

	go func() {
		defer logFile.Close()
		if timeoutTimer != nil {
			defer timeoutTimer.Stop()
		}
		waitErr := cmd.Wait()
		exitCode := 0
		if waitErr != nil {
			var ee *exec.ExitError
			if errors.As(waitErr, &ee) {
				exitCode = ee.ExitCode()
			} else {
				exitCode = -1
			}
		}
		var procCPUSec float64
		if cmd.ProcessState != nil {
			procCPUSec = cmd.ProcessState.UserTime().Seconds() + cmd.ProcessState.SystemTime().Seconds()
		}
		s.finishJob(entry, exitCode, procCPUSec, waitErr)
	}()
}

func (s *Scheduler) finishJob(entry *jobEntry, exitCode int, procCPUSec float64, runErr error) {
	s.mu.Lock()
	for i, r := range s.running {
		if r == entry {
			s.running = append(s.running[:i], s.running[i+1:]...)
			break
		}
	}
	now := s.now()
	s.mu.Unlock()

	entry.mu.Lock()
	if procCPUSec > entry.lastCPUSec {
		entry.lastCPUSec = procCPUSec
		entry.snap.CPUTimeSec = procCPUSec
	}
	entry.lastSampleTime = now
	entry.mu.Unlock()

	entry.mu.Lock()
	if entry.snap.State != protocol.JobCancelled {
		if runErr == nil && exitCode == 0 {
			entry.snap.State = protocol.JobSucceeded
		} else {
			entry.snap.State = protocol.JobFailed
			if runErr != nil {
				entry.snap.Error = runErr.Error()
			}
		}
	}
	code := exitCode
	entry.snap.ExitCode = &code
	entry.snap.FinishedAt = now.Unix()
	durationMs := max(int64(0), now.Sub(entry.startedAt).Milliseconds())
	if st, err := os.Stat(entry.logPath); err == nil {
		entry.snap.LogBytes = st.Size()
	}
	snap := entry.snap
	entry.mu.Unlock()

	// Record completed duration into the fixed 64-entry rolling stats ring buffer.
	if snap.StartedAt > 0 {
		runSec := max(int64(1), snap.FinishedAt-snap.StartedAt)
		s.mu.Lock()
		s.completedRing[s.completedHead] = completedSample{
			finishedAt: snap.FinishedAt,
			runSec:     runSec,
			memMiB:     snap.MemoryMiB,
		}
		s.completedHead = (s.completedHead + 1) % len(s.completedRing)
		if s.completedCount < len(s.completedRing) {
			s.completedCount++
		}
		s.mu.Unlock()
	}

	decision := "allowed"
	if snap.State == protocol.JobFailed {
		decision = "error"
	}
	_, _ = s.auditLog.Append(audit.Event{
		Action:      "exec.exit",
		Decision:    decision,
		HostID:      snap.HostID,
		Tenant:      snap.Tenant,
		WorkspaceID: entry.req.Attribution.WorkspaceID,
		AgentID:     entry.req.Attribution.AgentID,
		ThreadID:    entry.req.Attribution.ThreadID,
		RequestID:   entry.req.Attribution.RequestID,
		JobID:       snap.JobID,
		ExitCode:    &code,
		Metadata: map[string]string{
			"state":      string(snap.State),
			"cpuTimeSec": fmt.Sprintf("%.3f", snap.CPUTimeSec),
			"durationMs": fmt.Sprint(durationMs),
		},
	})

	entry.closeDone()
	s.dispatch()
}

func (s *Scheduler) sampleAndMaintain() {
	// The tick's power probe; it also dispatches when a battery pause lifts.
	s.RefreshPowerPolicy()
	vmPressure := sys.VMPressure()
	s.mu.Lock()
	gov := s.gov
	runningCopy := append([]*jobEntry(nil), s.running...)
	s.mu.Unlock()

	var ownRSSMiB int64
	for _, j := range runningCopy {
		j.mu.Lock()
		ownRSSMiB += j.snap.MeasuredRSSMiB
		j.mu.Unlock()
	}

	var govSnap governor.HostHeadroom
	var hasGov bool
	if gov != nil {
		govSnap, hasGov = gov.Snapshot(ownRSSMiB)
	}

	s.mu.Lock()
	now := s.now()
	var prioOps []priorityOp
	s.workerRSSMiB = ownRSSMiB
	s.vmPressure = vmPressure
	if hasGov {
		// EffectivePoolMiB already excludes Steward's AI reservation; subtract only other users' build RAM
		// (or fall back to FreeForBurstMiB + ownRSSMiB when EffectivePoolMiB is unset).
		if govSnap.EffectivePoolMiB > 0 {
			s.govPoolMiB = max(int64(512), govSnap.EffectivePoolMiB-govSnap.OtherBuildUsedMiB)
		} else if govSnap.FreeForBurstMiB > 0 {
			s.govPoolMiB = max(int64(512), govSnap.FreeForBurstMiB+ownRSSMiB)
		} else {
			s.govPoolMiB = 0
		}
		s.govExtUsedMiB = govSnap.ExternalUsedMiB
		s.govDiskFree = govSnap.SharedDiskFreeBytes
		s.govQueueDepth = govSnap.ExternalQueueDepth
		s.govAIActive = govSnap.AIActive
		s.govVMPressure = govSnap.VMPressure
	} else {
		s.govPoolMiB = 0
		s.govExtUsedMiB = 0
		s.govDiskFree = 0
		s.govQueueDepth = 0
		s.govAIActive = false
		s.govVMPressure = ""
	}
	// Expire pressure.sock reservations once when their TTL elapses.
	if !s.pressureExpires.IsZero() && now.After(s.pressureExpires) {
		if s.pressureLevel != protocol.PressureGreen {
			s.lastCalmAt = now
		}
		s.pressureLevel = protocol.PressureGreen
		s.extReservedMiB = 0
		s.pressureExpires = time.Time{}
	}
	effectiveLevel := s.effectivePressureLocked()
	switch effectiveLevel {
	case protocol.PressureCritical:
		s.lastCalmAt = now
		if s.ladderRung < 3 {
			s.ladderRung = 3
			prioOps = s.applyLadderLocked()
		}
	case protocol.PressureDegraded:
		s.lastCalmAt = now
		if s.ladderRung < 1 {
			s.ladderRung = 1
			prioOps = s.applyLadderLocked()
		}
	case protocol.PressureGreen:
		if s.ladderRung > 0 && now.Sub(s.lastCalmAt) >= calmStepDownInterval {
			s.ladderRung--
			s.lastCalmAt = now
			prioOps = s.applyLadderLocked()
		}
	}
	runningCopy = append([]*jobEntry(nil), s.running...)
	s.mu.Unlock()

	applyPriorityOps(prioOps)

	// Emergency OS free-disk floor protection: terminate newest running job if disk plunges below floor.
	if breached, freeBytes, floorBytes := s.storage.FreeDiskFloorBreached(); breached && len(runningCopy) > 0 {
		victim := runningCopy[len(runningCopy)-1]
		victim.mu.Lock()
		vPGID := victim.pgid
		vHostID := victim.snap.HostID
		vTenant := victim.snap.Tenant
		vJobID := victim.snap.JobID
		vAttr := victim.req.Attribution
		victim.snap.State = protocol.JobCancelled
		victim.snap.Error = fmt.Sprintf("cancelled: OS free disk %s below safety floor %s", formatBytes(freeBytes), formatBytes(floorBytes))
		victim.mu.Unlock()
		if vPGID > 0 {
			_ = sys.SignalProcessGroup(vPGID, syscall.SIGCONT)
			_ = sys.SignalProcessGroup(vPGID, syscall.SIGTERM)
			scheduleGuardedKill(vPGID, 2*time.Second, victim.doneCh)
		}
		_, _ = s.auditLog.Append(audit.Event{
			Action:      "exec.disk_floor_kill",
			Decision:    "denied",
			Reason:      fmt.Sprintf("free disk %s breached OS floor %s", formatBytes(freeBytes), formatBytes(floorBytes)),
			HostID:      vHostID,
			Tenant:      vTenant,
			WorkspaceID: vAttr.WorkspaceID,
			AgentID:     vAttr.AgentID,
			ThreadID:    vAttr.ThreadID,
			RequestID:   vAttr.RequestID,
			JobID:       vJobID,
		})
	}

	for _, j := range runningCopy {
		j.mu.Lock()
		pgid := j.pgid
		prevCPU := j.lastCPUSec
		memLimit := j.snap.MemoryMiB
		tenant := j.snap.Tenant
		hostID := j.snap.HostID
		jobID := j.snap.JobID
		attr := j.req.Attribution
		j.mu.Unlock()

		if pgid <= 0 {
			continue
		}
		usage := sys.MeasureProcessGroup(pgid)
		rssMiB := usage.RSSBytes / (1024 * 1024)

		j.mu.Lock()
		if dt := now.Sub(j.lastSampleTime).Seconds(); dt > 0 {
			rate := max(0, usage.CPUTimeSec-prevCPU) / dt
			j.cpuCores = (j.cpuCores + rate) / 2
		}
		j.lastCPUSec = max(prevCPU, usage.CPUTimeSec)
		j.lastSampleTime = now
		j.snap.CPUTimeSec = j.lastCPUSec
		j.snap.MeasuredRSSMiB = rssMiB
		j.mu.Unlock()

		// Enforce memory budget with a 15% soft cushion before killing the process group.
		if memLimit > 0 && rssMiB > (memLimit*115)/100 {
			_ = sys.SignalProcessGroup(pgid, syscall.SIGKILL)
			_, _ = s.auditLog.Append(audit.Event{
				Action:      "exec.oom_kill",
				Decision:    "denied",
				Reason:      fmt.Sprintf("process tree RSS %d MiB exceeded budget %d MiB", rssMiB, memLimit),
				HostID:      hostID,
				Tenant:      tenant,
				WorkspaceID: attr.WorkspaceID,
				AgentID:     attr.AgentID,
				ThreadID:    attr.ThreadID,
				RequestID:   attr.RequestID,
				JobID:       jobID,
			})
		}
	}
	s.mu.Lock()
	cpuOps := s.applyCPUCapLocked(now)
	s.mu.Unlock()
	applyPriorityOps(cpuOps)
	s.dispatch()
}

// Kick re-runs admission after a local preference change.
func (s *Scheduler) Kick() { s.dispatch() }

// declaredCores is the CPU a job claims at admission: its requested cores, or one.
func declaredCores(req protocol.ExecStartRequest) float64 {
	if req.CPUCores > 0 {
		return float64(req.CPUCores)
	}
	return 1
}

// CPUBudgetCores returns the cores jobs may use under Config.MaxCPUPercent and
// whether a cap is set.
func (s *Scheduler) CPUBudgetCores() (float64, bool) {
	pct := identity.EffectiveCapPercent(s.store.Config().MaxCPUPercent)
	return float64(s.cpuCount) * float64(pct) / 100, pct < 100
}

// freeCPUCoresLocked returns the CPU budget left after running jobs, each
// counted at the larger of its declared cores and its measured use.
func (s *Scheduler) freeCPUCoresLocked() (float64, bool) {
	budget, capped := s.CPUBudgetCores()
	if !capped {
		return budget, false
	}
	for _, r := range s.running {
		r.mu.Lock()
		budget -= max(declaredCores(r.req), r.cpuCores)
		r.mu.Unlock()
	}
	return budget, true
}

const (
	cpuThrottleHold    = time.Minute // minimum time a job stays throttled
	cpuReleaseFraction = 0.7         // release once measured use falls below this share of the budget
)

// applyCPUCapLocked keeps measured job CPU under Config.MaxCPUPercent. Over
// budget, the newest unthrottled job moves to efficiency mode; once use settles
// below the release threshold, the oldest throttled job is restored. It never
// pauses or kills a job.
func (s *Scheduler) applyCPUCapLocked(now time.Time) []priorityOp {
	budget, capped := s.CPUBudgetCores()
	var used float64
	var newest, oldestThrottled *jobEntry
	var ops []priorityOp
	for _, r := range s.running {
		r.mu.Lock()
		used += r.cpuCores
		switch {
		case !capped && r.cpuThrottled:
			// Cap removed: restore every throttled job.
			r.cpuThrottled = false
			if s.ladderRung == 0 && r.pgid > 0 {
				ops = append(ops, priorityOp{pgid: r.pgid, nice: restingNice(r), background: false})
			}
		case r.cpuThrottled:
			if oldestThrottled == nil {
				oldestThrottled = r
			}
		case r.pgid > 0:
			newest = r
		}
		r.mu.Unlock()
	}
	if !capped {
		return ops
	}
	switch {
	case used > budget && newest != nil:
		newest.mu.Lock()
		newest.cpuThrottled = true
		newest.cpuThrottledAt = now
		ops = append(ops, priorityOp{pgid: newest.pgid, nice: 19, background: true})
		newest.mu.Unlock()
	case used < budget*cpuReleaseFraction && oldestThrottled != nil && s.ladderRung == 0:
		oldestThrottled.mu.Lock()
		if now.Sub(oldestThrottled.cpuThrottledAt) >= cpuThrottleHold {
			oldestThrottled.cpuThrottled = false
			ops = append(ops, priorityOp{pgid: oldestThrottled.pgid, nice: restingNice(oldestThrottled), background: false})
		}
		oldestThrottled.mu.Unlock()
	}
	return ops
}

// restingNice is a job's rung-0 priority. Callers hold j.mu.
func restingNice(j *jobEntry) int {
	if j.snap.Borrowed || j.snap.Priority == protocol.PriorityBackground {
		return 15
	}
	return 5
}

// applyLadderLocked applies the 4-rung throttling ladder across active jobs and returns
// priority/efficiency operations to execute outside s.mu and j.mu.
// Non-restartable jobs use floor-only nice + efficiency mode rather than SIGSTOP so
// live builds, sockets, and file locks never deadlock or pin RAM unnecessarily; only
// jobs explicitly marked Restartable=true are paused via SIGSTOP at Rungs 2-3.
func (s *Scheduler) applyLadderLocked() []priorityOp {
	// Sort running newest-first so newest borrowers yield first.
	type sortableJob struct {
		entry     *jobEntry
		startedAt int64
	}
	ordered := make([]sortableJob, 0, len(s.running))
	for _, r := range s.running {
		r.mu.Lock()
		st := r.snap.StartedAt
		r.mu.Unlock()
		ordered = append(ordered, sortableJob{entry: r, startedAt: st})
	}
	sort.Slice(ordered, func(i, j int) bool {
		return ordered[i].startedAt > ordered[j].startedAt
	})

	var ops []priorityOp
	for _, item := range ordered {
		j := item.entry
		j.mu.Lock()
		pgid := j.pgid
		borrowed := j.snap.Borrowed
		bg := j.snap.Priority == protocol.PriorityBackground
		restartable := j.req.Restartable
		baseNice := 5
		if borrowed || bg {
			baseNice = 15
		}
		switch s.ladderRung {
		case 0:
			if j.snap.State == protocol.JobPaused {
				_ = sys.SignalProcessGroup(pgid, syscall.SIGCONT)
				j.snap.State = protocol.JobRunning
			}
			if pgid > 0 {
				if j.cpuThrottled {
					ops = append(ops, priorityOp{pgid: pgid, nice: 19, background: true})
				} else {
					ops = append(ops, priorityOp{pgid: pgid, nice: baseNice, background: false})
				}
			}
		case 1:
			if j.snap.State == protocol.JobPaused {
				_ = sys.SignalProcessGroup(pgid, syscall.SIGCONT)
				j.snap.State = protocol.JobRunning
			}
			if pgid > 0 {
				// A job throttled by the CPU cap stays in efficiency mode.
				if borrowed || bg || j.cpuThrottled {
					ops = append(ops, priorityOp{pgid: pgid, nice: 19, background: true})
				} else {
					ops = append(ops, priorityOp{pgid: pgid, nice: baseNice, background: false})
				}
			}
		case 2:
			if borrowed || bg {
				if pgid > 0 {
					ops = append(ops, priorityOp{pgid: pgid, nice: 19, background: true})
				}
				if restartable && j.snap.State == protocol.JobRunning {
					_ = sys.SignalProcessGroup(pgid, syscall.SIGSTOP)
					j.snap.State = protocol.JobPaused
				}
			} else {
				if j.snap.State == protocol.JobPaused {
					_ = sys.SignalProcessGroup(pgid, syscall.SIGCONT)
					j.snap.State = protocol.JobRunning
				}
				if pgid > 0 {
					targetNice := 19
					if j.snap.Priority == protocol.PriorityUrgent {
						targetNice = 10
					}
					ops = append(ops, priorityOp{pgid: pgid, nice: targetNice, background: j.snap.Priority != protocol.PriorityUrgent})
				}
			}
		case 3:
			if pgid > 0 {
				ops = append(ops, priorityOp{pgid: pgid, nice: 19, background: true})
			}
			if restartable && j.snap.State == protocol.JobRunning {
				_ = sys.SignalProcessGroup(pgid, syscall.SIGSTOP)
				j.snap.State = protocol.JobPaused
			}
		}
		j.mu.Unlock()
	}
	return ops
}

func (s *Scheduler) buildPoolMemLocked() int64 {
	var pool int64
	if s.govPoolMiB > 0 {
		pool = s.govPoolMiB - s.extReservedMiB
	} else {
		pool = s.totalMemMiB - s.reservedOSMiB - s.extReservedMiB
	}
	// The owner's RAM cap is a share of physical memory and only ever shrinks the pool.
	if pct := identity.EffectiveCapPercent(s.store.Config().MaxMemoryPercent); pct < 100 {
		pool = min(pool, s.machineMemMiB*int64(pct)/100)
	}
	if pool < 512 {
		return 512
	}
	return pool
}

// ResourceCaps estimates what the configured percentage caps allow on this machine.
type ResourceCaps struct {
	MemoryCapMiB     int64   `json:"memoryCapMiB"`     // RAM jobs may reserve
	MemoryUsedMiB    int64   `json:"memoryUsedMiB"`    // RAM reserved by running jobs
	CPUCapCores      float64 `json:"cpuCapCores"`      // cores jobs may use
	CPUUsedCores     float64 `json:"cpuUsedCores"`     // cores running jobs are using
	CPUThrottledJobs int     `json:"cpuThrottledJobs"` // jobs held in efficiency mode by the CPU cap
	DiskTotalBytes   int64   `json:"diskTotalBytes"`
	DiskCapBytes     int64   `json:"diskCapBytes"` // disk use above which jobs are refused
}

// ResourceCaps reports the current cap estimates and job usage for status displays.
func (s *Scheduler) ResourceCaps() ResourceCaps {
	var caps ResourceCaps
	caps.CPUCapCores, _ = s.CPUBudgetCores()
	s.mu.Lock()
	caps.MemoryCapMiB = s.buildPoolMemLocked()
	for _, r := range s.running {
		r.mu.Lock()
		caps.MemoryUsedMiB += r.snap.MemoryMiB
		caps.CPUUsedCores += r.cpuCores
		if r.cpuThrottled {
			caps.CPUThrottledJobs++
		}
		r.mu.Unlock()
	}
	s.mu.Unlock()
	total, floor := s.storage.DiskCapBytes()
	caps.DiskTotalBytes = total
	caps.DiskCapBytes = max(0, total-floor)
	return caps
}

func (s *Scheduler) freeBuildMemLocked() int64 {
	var used int64
	for _, r := range s.running {
		used += r.snap.MemoryMiB
	}
	free := s.buildPoolMemLocked() - used
	if free < 0 {
		return 0
	}
	return free
}

func (s *Scheduler) tenantShareLocked(tenant string) float64 {
	peers := s.store.ActivePeers()
	weights := make(map[string]float64)
	for _, p := range peers {
		w := p.ShareWeight
		if w <= 0 {
			w = 1.0
		}
		if existing, ok := weights[p.Tenant]; !ok || w > existing {
			weights[p.Tenant] = w
		}
	}
	if _, ok := weights[tenant]; !ok {
		weights[tenant] = 1.0
	}
	var total float64
	for _, w := range weights {
		total += w
	}
	if total <= 0 {
		return 1.0
	}
	return weights[tenant] / total
}

func (s *Scheduler) lookupForTenant(tenant, jobID string) (*jobEntry, error) {
	s.mu.Lock()
	entry, ok := s.jobs[jobID]
	s.mu.Unlock()
	if !ok {
		return nil, fmt.Errorf("job not found: %s", jobID)
	}
	if tenant != "" && entry.snap.Tenant != tenant {
		return nil, errors.New("access denied: job belongs to another tenant")
	}
	return entry, nil
}

func readLogSlice(path string, offset, maxBytes int64) (string, int64, bool) {
	f, err := os.Open(path)
	if err != nil {
		return "", offset, false
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return "", offset, false
	}
	size := st.Size()
	if offset < 0 {
		offset = 0
	}
	if offset >= size {
		return "", size, false
	}
	if _, err := f.Seek(offset, io.SeekStart); err != nil {
		return "", offset, false
	}
	toRead := min(maxBytes, size-offset)
	buf := make([]byte, toRead)
	n, _ := io.ReadFull(f, buf)
	nextOff := offset + int64(n)
	return string(buf[:n]), nextOff, nextOff < size
}

func buildJobEnv(callerEnv map[string]string) []string {
	env := minimalEnv()
	for k, v := range callerEnv {
		if k == "" || strings.ContainsRune(k, '=') || strings.ContainsRune(k, 0) || strings.ContainsRune(v, 0) {
			continue
		}
		env = append(env, k+"="+v)
	}
	return env
}

func minimalEnv() []string {
	pathVal := safeDefaultPath
	if p := os.Getenv("PATH"); p != "" {
		pathVal = p
	}
	home := os.Getenv("HOME")
	userName := os.Getenv("USER")
	env := []string{
		"PATH=" + pathVal,
		"HOME=" + home,
		"USER=" + userName,
		"LANG=en_US.UTF-8",
		"TERM=dumb",
	}
	// Preserve TMPDIR (or steer it inside $HOME/.tmp) so compiler/build temp files
	// count against quota-enforced user volumes instead of spilling onto OS /tmp.
	tmpDir := os.Getenv("TMPDIR")
	if tmpDir == "" && home != "" {
		candidate := filepath.Join(home, ".tmp")
		if st, err := os.Stat(candidate); err == nil && st.IsDir() {
			tmpDir = candidate
		}
	}
	if tmpDir != "" {
		env = append(env, "TMPDIR="+tmpDir)
	}
	return env
}
