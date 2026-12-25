// Package protocol defines wire types, capabilities, and pairing tokens for vorteo-node.
// Wire schemas are strictly append-only so Nodes and Hosts update independently.
package protocol

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode"
)

const (
	// WireVersion is negotiated independently of Vorteo Host releases.
	WireVersion = 1

	// PairingTokenPrefix identifies serialized pairing tokens.
	PairingTokenPrefix = "vnode1."

	// DefaultChunkBytes is the streaming transfer chunk size (4 MiB).
	DefaultChunkBytes int64 = 4 << 20

	// MaxTransferBytes bounds a single transfer artifact (256 GiB).
	MaxTransferBytes int64 = 256 << 30
)

// ExecutionProfile controls OS and filesystem boundaries on a Node.
type ExecutionProfile string

const (
	ProfileFullUser   ExecutionProfile = "full-user"
	ProfileScopedUser ExecutionProfile = "scoped-user"
)

// Valid reports whether p is a recognized unprivileged execution profile.
func (p ExecutionProfile) Valid() bool {
	switch p {
	case ProfileFullUser, ProfileScopedUser:
		return true
	default:
		return false
	}
}

// Capability names an optional Node capability advertised during handshake.
type Capability string

const (
	CapExec         Capability = "exec"
	CapFSRead       Capability = "fs:read"
	CapFSWrite      Capability = "fs:write"
	CapTransfer     Capability = "transfer"
	CapTelemetry    Capability = "telemetry"
	CapFairShare    Capability = "fair_share"
	CapPressureHook Capability = "pressure_hook"
	CapAuditWitness Capability = "audit_witness"
	CapSelfUpdate   Capability = "self_update"
	CapReverseDial  Capability = "reverse_dial"
	CapDrain        Capability = "drain"
	CapAuditAll     Capability = "audit:all"
)

// PriorityClass selects scheduling tier and DRF cost multiplier.
type PriorityClass string

const (
	PriorityUrgent     PriorityClass = "urgent"     // 2x cost, max 1 active/tenant
	PriorityNormal     PriorityClass = "normal"     // 1x cost, default
	PriorityBackground PriorityClass = "background" // 0.5x cost, yields first
)

// Valid reports whether c is a valid priority class.
func (c PriorityClass) Valid() bool {
	switch c {
	case PriorityUrgent, PriorityNormal, PriorityBackground:
		return true
	default:
		return false
	}
}

// CostMultiplier returns the DRF billing weight for the priority class.
func (c PriorityClass) CostMultiplier() float64 {
	switch c {
	case PriorityUrgent:
		return 2.0
	case PriorityBackground:
		return 0.5
	default:
		return 1.0
	}
}

// AuditMode controls behavior when an audit witness is unavailable.
type AuditMode string

const (
	AuditModeStrict   AuditMode = "strict"   // fail-closed on witness error/mismatch
	AuditModeBuffered AuditMode = "buffered" // buffer signed local chain and reconcile
)

// PressureLevel represents external high-priority workload pressure (e.g. oMLX).
type PressureLevel string

const (
	PressureGreen    PressureLevel = "green"
	PressureDegraded PressureLevel = "degraded"
	PressureCritical PressureLevel = "critical"
)

// PairingToken is minted by a Vorteo Host and consumed by `vorteo-node link`.
type PairingToken struct {
	Version         int    `json:"v"`
	HostID          string `json:"hostId"`
	HostLabel       string `json:"hostLabel"`
	HostEndpoint    string `json:"hostEndpoint"`
	HostFingerprint string `json:"hostFingerprint"`
	HostCertPEM     string `json:"hostCertPem"`
	Nonce           string `json:"nonce"`
	ExpiresAt       int64  `json:"expiresAt"` // Unix seconds
	Direction       string `json:"direction"` // "inbound" | "outbound" | "both"
}

var (
	// DigestRE matches lowercase 64-hex SHA-256 digests.
	DigestRE = regexp.MustCompile(`^[0-9a-f]{64}$`)
	// NameRE matches safe identifier tokens.
	NameRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$`)
)

// EncodePairingToken serializes a PairingToken into a copy-pasteable string.
func EncodePairingToken(tok PairingToken) (string, error) {
	if tok.Version == 0 {
		tok.Version = WireVersion
	}
	if !DigestRE.MatchString(tok.HostFingerprint) {
		return "", errors.New("invalid host fingerprint")
	}
	if tok.HostID == "" || tok.Nonce == "" || tok.HostCertPEM == "" {
		return "", errors.New("pairing token missing required fields")
	}
	if tok.ExpiresAt <= 0 {
		return "", errors.New("pairing token requires positive expiresAt")
	}
	raw, err := json.Marshal(tok)
	if err != nil {
		return "", err
	}
	return PairingTokenPrefix + base64.RawURLEncoding.EncodeToString(raw), nil
}

// DecodePairingToken parses and validates a serialized pairing token.
func DecodePairingToken(encoded string, now time.Time) (PairingToken, error) {
	var tok PairingToken
	trimmed := strings.TrimSpace(encoded)
	if !strings.HasPrefix(trimmed, PairingTokenPrefix) {
		return tok, errors.New("invalid pairing token prefix")
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(trimmed, PairingTokenPrefix))
	if err != nil {
		return tok, errors.New("corrupt pairing token encoding")
	}
	if err := json.Unmarshal(raw, &tok); err != nil {
		return tok, errors.New("invalid pairing token JSON")
	}
	if tok.Version != WireVersion {
		return tok, errors.New("unsupported pairing token version")
	}
	if !DigestRE.MatchString(tok.HostFingerprint) || tok.HostID == "" || tok.Nonce == "" || tok.HostCertPEM == "" {
		return tok, errors.New("incomplete pairing token")
	}
	if tok.ExpiresAt <= 0 {
		return tok, errors.New("pairing token missing expiration")
	}
	if now.Unix() > tok.ExpiresAt {
		return tok, errors.New("pairing token expired")
	}
	return tok, nil
}

// Attribution binds every remote RPC to its originating Host, workspace, agent, and thread.
type Attribution struct {
	HostID      string `json:"hostId,omitempty"`
	WorkspaceID string `json:"workspaceId,omitempty"`
	AgentID     string `json:"agentId,omitempty"`
	ThreadID    string `json:"threadId,omitempty"`
	RequestID   string `json:"requestId,omitempty"`
}

// NodePower separates the energy source, charge activity and scheduler decision.
type NodePower struct {
	Source         string `json:"source"`
	ChargeState    string `json:"chargeState,omitempty"`
	BatteryPercent *int   `json:"batteryPercent,omitempty"`
	BatteryPaused  bool   `json:"batteryPaused"`
}

// NodeInfo is returned by GET /v1/status (and pushed in heartbeats).
type NodeInfo struct {
	NodeID            string              `json:"nodeId"`
	Name              string              `json:"name"`
	Version           string              `json:"version"`
	Channel           string              `json:"channel"`
	WireVersion       int                 `json:"wireVersion"`
	Fingerprint       string              `json:"fingerprint"`
	Profile           ExecutionProfile    `json:"profile"`
	AuditMode         AuditMode           `json:"auditMode"`
	OS                string              `json:"os"`
	Arch              string              `json:"arch"`
	Hostname          string              `json:"hostname"`
	Capabilities      []Capability        `json:"capabilities"`
	AllowedRoots      []string            `json:"allowedRoots,omitempty"`
	DefaultRoot       string              `json:"defaultRoot,omitempty"`
	Telemetry         TelemetrySnapshot   `json:"telemetry"`
	Toolchains        map[string]string   `json:"toolchains,omitempty"`
	FairShare         *FairShareView      `json:"fairShare,omitempty"`
	QueueStats        *QueueStatsSnapshot `json:"queueStats,omitempty"`
	AuditHeadSeq      uint64              `json:"auditHeadSeq"`
	AuditHeadID       string              `json:"auditHeadId,omitempty"`
	Power             *NodePower          `json:"power,omitempty"`
	Draining          bool                `json:"draining"`
	FollowHostRelease bool                `json:"followHostRelease,omitempty"`
	UpdateState       string              `json:"updateState,omitempty"`
	UpdateError       string              `json:"updateError,omitempty"`
	TailscaleKey      *TailscaleKeyInfo   `json:"tailscaleKey,omitempty"`
	ShellStart        *ShellStartInfo     `json:"shellStart,omitempty"`
	ObservedAt        int64               `json:"observedAt"`
}

// UpdateRequest asks a Worker to check or apply an Ed25519-signed release update.
// The Worker independently validates the manifest URL allowlist, Ed25519 signature,
// anti-downgrade rules, and binary SHA-256 before swapping.
type UpdateRequest struct {
	FollowHostRelease bool   `json:"followHostRelease,omitempty"`
	Tag               string `json:"tag,omitempty"`         // optional node-* release tag (e.g. "node-26.12.15-beta.11")
	Channel           string `json:"channel,omitempty"`     // "beta" | "stable" (defaults to Worker's configured channel)
	ManifestURL       string `json:"manifestUrl,omitempty"` // optional explicit allowlisted manifest URL
	DryRun            bool   `json:"dryRun,omitempty"`      // check + verify signature without installing
	// DrainSeconds lets a followed Host release wait on a busy Node: new jobs are refused for up
	// to this long while every accepted job, running or queued, finishes.
	DrainSeconds int `json:"drainSeconds,omitempty"`
}

// UpdateResponse reports the outcome or asynchronous acceptance of a Worker update request.
type UpdateResponse struct {
	Accepted       bool   `json:"accepted"`
	Status         string `json:"status"` // "up_to_date" | "update_available" | "applying" | "applied" | "rolled_back" | "failed"
	CurrentVersion string `json:"currentVersion"`
	TargetVersion  string `json:"targetVersion,omitempty"`
	Channel        string `json:"channel,omitempty"`
	Message        string `json:"message,omitempty"`
}

// TailscaleKeyInfo warns when a Tailscale node key is approaching expiry.
type TailscaleKeyInfo struct {
	DNSName    string `json:"dnsName,omitempty"`
	ExpiresAt  int64  `json:"expiresAt,omitempty"` // 0 = no expiry
	ExpiringIn int64  `json:"expiringInSeconds,omitempty"`
	Warning    string `json:"warning,omitempty"`
}

// ShellStartInfo reports how long the account's own shell takes to open, with its start-up files and
// without them. Warning is set only when those files make it slow.
type ShellStartInfo struct {
	Shell      string   `json:"shell"`
	StartMs    int64    `json:"startMs"`
	BareMs     *int64   `json:"bareMs,omitempty"`
	TimedOut   bool     `json:"timedOut,omitempty"`
	Causes     []string `json:"causes,omitempty"` // file, line number and tool; never the line itself
	Warning    string   `json:"warning,omitempty"`
	MeasuredAt int64    `json:"measuredAt"`
}

// TelemetrySnapshot reports live machine resources for placement decisions.
type TelemetrySnapshot struct {
	CPUCores         int           `json:"cpuCores"`
	Load1            float64       `json:"load1"`
	Load5            float64       `json:"load5"`
	TotalMemoryMiB   int64         `json:"totalMemoryMiB"`
	FreeMemoryMiB    int64         `json:"freeMemoryMiB"`
	ReservedMemMiB   int64         `json:"reservedMemoryMiB"`
	AvailableMemMiB  int64         `json:"availableMemoryMiB"`
	DiskFreeBytes    int64         `json:"diskFreeBytes"`
	MinFreeDiskBytes int64         `json:"minFreeDiskBytes,omitempty"`
	DiskTotalBytes   int64         `json:"diskTotalBytes,omitempty"`
	MaxMemoryPercent int           `json:"maxMemoryPercent,omitempty"` // owner cap on job RAM (percent of machine RAM)
	MaxCPUPercent    int           `json:"maxCpuPercent,omitempty"`    // owner cap on job CPU (percent of cores)
	MaxDiskPercent   int           `json:"maxDiskPercent,omitempty"`   // disk fullness above which jobs are refused
	GPUDescription   string        `json:"gpuDescription,omitempty"`
	Governor         string        `json:"governor,omitempty"`
	Pressure         PressureLevel `json:"pressure"`
	VMPressure       PressureLevel `json:"vmPressure,omitempty"`
	LadderRung       int           `json:"ladderRung"`
	ActiveJobs       int           `json:"activeJobs"`
	QueuedJobs       int           `json:"queuedJobs"`
}

// QueueStatsSnapshot exposes privacy-preserving rolling queue drain metrics without
// leaking peer commands or identities.
type QueueStatsSnapshot struct {
	Completed1h       int     `json:"completed1h"`
	MemGiBCompleted1h float64 `json:"memGiBCompleted1h"`
	MedianRunSec24h   int64   `json:"medianRunSec24h"`
	P90RunSec24h      int64   `json:"p90RunSec24h"`
	TotalQueued       int     `json:"totalQueued"`
}

// FairShareView exposes a tenant's live DRF standing, storage usage, and queue posture.
type FairShareView struct {
	Tenant         string  `json:"tenant"`
	ShareFraction  float64 `json:"shareFraction"`
	DecayedUsage   float64 `json:"decayedUsage"`
	ActiveJobs     int     `json:"activeJobs"`
	QueuedJobs     int     `json:"queuedJobs"`
	BorrowedJobs   int     `json:"borrowedJobs"`
	PausedJobs     int     `json:"pausedJobs"`
	DiskUsedBytes  int64   `json:"diskUsedBytes,omitempty"`
	DiskQuotaBytes int64   `json:"diskQuotaBytes,omitempty"`
}

// ExecStartRequest starts a managed command/job on a Node.
type ExecStartRequest struct {
	Attribution    Attribution       `json:"attribution"`
	IdempotencyKey string            `json:"idempotencyKey,omitempty"`
	Title          string            `json:"title,omitempty"`   // short human label (ideally under five words)
	Command        string            `json:"command,omitempty"` // shell command run via /bin/sh -c or bash -lc
	Argv           []string          `json:"argv,omitempty"`    // direct exec without shell when non-empty
	Cwd            string            `json:"cwd,omitempty"`
	Env            map[string]string `json:"env,omitempty"`
	MemoryMiB      int64             `json:"memoryMiB,omitempty"`
	CPUCores       int               `json:"cpuCores,omitempty"`
	Priority       PriorityClass     `json:"priority,omitempty"`
	LocalRank      int               `json:"localRank,omitempty"`    // reorders only this tenant's queue
	EstimatedSec   int               `json:"estimatedSec,omitempty"` // optional advisory duration hint (1..86400s)
	Restartable    bool              `json:"restartable,omitempty"`
	TimeoutSec     int               `json:"timeoutSec,omitempty"`
}

// MaxJobTitleRunes bounds a job title after sanitizing.
const MaxJobTitleRunes = 48

// SanitizeJobTitle collapses whitespace, drops control and invisible formatting
// characters, and truncates a caller-supplied job title for safe local display.
func SanitizeJobTitle(raw string) string {
	var b strings.Builder
	space := false
	count := 0
	for _, ch := range raw {
		if unicode.IsSpace(ch) {
			space = b.Len() > 0
			continue
		}
		if unicode.IsControl(ch) || unicode.Is(unicode.Cf, ch) {
			continue
		}
		if space {
			if count+1 >= MaxJobTitleRunes {
				break
			}
			b.WriteRune(' ')
			count++
			space = false
		}
		if count >= MaxJobTitleRunes {
			break
		}
		b.WriteRune(ch)
		count++
	}
	return b.String()
}

// JobState is the lifecycle state of a managed execution job.
type JobState string

const (
	JobQueued    JobState = "queued"
	JobRunning   JobState = "running"
	JobPaused    JobState = "paused"
	JobSucceeded JobState = "succeeded"
	JobFailed    JobState = "failed"
	JobCancelled JobState = "cancelled"
)

// JobSnapshot describes a managed job's state, placement, and resource usage.
type JobSnapshot struct {
	JobID                 string        `json:"jobId"`
	IdempotencyKey        string        `json:"idempotencyKey,omitempty"`
	Title                 string        `json:"title,omitempty"`
	Tenant                string        `json:"tenant"`
	HostID                string        `json:"hostId"`
	Cwd                   string        `json:"cwd"`
	State                 JobState      `json:"state"`
	Priority              PriorityClass `json:"priority"`
	Borrowed              bool          `json:"borrowed"`
	MemoryMiB             int64         `json:"memoryMiB"`
	MeasuredRSSMiB        int64         `json:"measuredRssMiB"`
	CPUTimeSec            float64       `json:"cpuTimeSec"`
	ExitCode              *int          `json:"exitCode,omitempty"`
	Error                 string        `json:"error,omitempty"`
	CreatedAt             int64         `json:"createdAt"`
	StartedAt             int64         `json:"startedAt,omitempty"`
	FinishedAt            int64         `json:"finishedAt,omitempty"`
	LogBytes              int64         `json:"logBytes"`
	QueuePosition         int           `json:"queuePosition,omitempty"`
	TenantQueuePosition   int           `json:"tenantQueuePosition,omitempty"`
	QueuedAheadMemMiB     int64         `json:"queuedAheadMemMiB,omitempty"`
	EstimatedSec          int           `json:"estimatedSec,omitempty"`
	EstimatedRemainingSec int           `json:"estimatedRemainingSec,omitempty"`
}

// ExecWaitRequest waits up to TimeoutSec (clamped to <=50s) for job progress or completion.
type ExecWaitRequest struct {
	JobID      string `json:"jobId"`
	LogOffset  int64  `json:"logOffset,omitempty"`
	MaxBytes   int64  `json:"maxBytes,omitempty"`
	TimeoutSec int    `json:"timeoutSec,omitempty"`
}

// ExecWaitResponse returns job state plus incremental log output.
type ExecWaitResponse struct {
	Job           JobSnapshot `json:"job"`
	LogChunk      string      `json:"logChunk,omitempty"`
	NextLogOffset int64       `json:"nextLogOffset"`
	Truncated     bool        `json:"truncated,omitempty"`
}

// FSRequest is a scoped filesystem RPC.
type FSRequest struct {
	Attribution Attribution `json:"attribution"`
	Action      string      `json:"action"` // list | stat | read | write | edit | glob | search | mkdir | delete
	Path        string      `json:"path"`
	Content     string      `json:"content,omitempty"`
	OldText     string      `json:"oldText,omitempty"`
	NewText     string      `json:"newText,omitempty"`
	ReplaceAll  bool        `json:"replaceAll,omitempty"`
	Pattern     string      `json:"pattern,omitempty"`
	Query       string      `json:"query,omitempty"`
	StartLine   int         `json:"startLine,omitempty"`
	EndLine     int         `json:"endLine,omitempty"`
	MaxEntries  int         `json:"maxEntries,omitempty"`
	Offset      int64       `json:"offset,omitempty"`
	Length      int64       `json:"length,omitempty"`
}

// FSEntry represents one directory or search entry.
type FSEntry struct {
	Name    string `json:"name"`
	Path    string `json:"path"`
	IsDir   bool   `json:"isDir"`
	Size    int64  `json:"size"`
	Mode    string `json:"mode"`
	ModTime int64  `json:"modTime"`
	FileID  string `json:"fileId,omitempty"`
}

// FSResponse is returned by /v1/fs.
type FSResponse struct {
	Path       string        `json:"path"`
	Entries    []FSEntry     `json:"entries,omitempty"`
	Entry      *FSEntry      `json:"entry,omitempty"`
	Content    string        `json:"content,omitempty"`
	TotalLines int           `json:"totalLines,omitempty"`
	Matches    []FSSearchHit `json:"matches,omitempty"`
	Bytes      int64         `json:"bytes,omitempty"`
	SHA256     string        `json:"sha256,omitempty"`
	Truncated  bool          `json:"truncated,omitempty"`
}

// FSSearchHit represents a single content search match.
type FSSearchHit struct {
	Path string `json:"path"`
	Line int    `json:"line"`
	Text string `json:"text"`
}

// TransferInitRequest initiates or resumes a push or pull transfer.
type TransferInitRequest struct {
	Attribution    Attribution `json:"attribution"`
	TransferID     string      `json:"transferId,omitempty"`
	Direction      string      `json:"direction"` // "push" (Host->Node) | "pull" (Node->Host)
	Path           string      `json:"path"`
	TotalBytes     int64       `json:"totalBytes,omitempty"`
	ExpectedSHA256 string      `json:"expectedSha256,omitempty"`
	Overwrite      bool        `json:"overwrite,omitempty"`
}

// TransferStatus describes an active or completed transfer session.
type TransferStatus struct {
	TransferID    string `json:"transferId"`
	Direction     string `json:"direction"`
	Path          string `json:"path"`
	TotalBytes    int64  `json:"totalBytes"`
	ReceivedBytes int64  `json:"receivedBytes"`
	SHA256        string `json:"sha256,omitempty"`
	FileID        string `json:"fileId,omitempty"`
	State         string `json:"state"` // "active" | "completed" | "failed"
	Error         string `json:"error,omitempty"`
}
