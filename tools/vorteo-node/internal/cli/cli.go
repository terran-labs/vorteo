// Package cli implements the unified vorteo-node command-line interface and installer UX.
package cli

import (
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/audit"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/daemon"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/governor"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/identity"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/profile"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/protocol"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/sched"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/sys"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/updater"
)

// ExitError lets subcommands signal an explicit process exit status (e.g. exit 3 for agent-mode questions).
type ExitError struct {
	Code int
	Err  error
}

func (e *ExitError) Error() string {
	if e.Err == nil {
		return ""
	}
	return e.Err.Error()
}

func (e *ExitError) Unwrap() error { return e.Err }

// Main executes the CLI and returns the OS exit code.
func Main(args []string) int {
	if err := Run(args); err != nil {
		var exitErr *ExitError
		if errors.As(err, &exitErr) {
			if exitErr.Err != nil {
				fmt.Fprintf(os.Stderr, "vorteo-node: %v\n", exitErr.Err)
			}
			return exitErr.Code
		}
		fmt.Fprintf(os.Stderr, "vorteo-node: %v\n", err)
		return 1
	}
	return 0
}

func defaultStateDir() string {
	if v := os.Getenv("VORTEO_NODE_STATE"); v != "" {
		return v
	}
	if v := os.Getenv("VORTEO_WORKER_STATE"); v != "" {
		return v
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".vorteo-node")
}

// reorderFlagsFirst allows POSIX-style `vorteo-node link <token> --state ...` flags after positionals.
func reorderFlagsFirst(args []string) []string {
	var flags, pos []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			pos = append(pos, args[i+1:]...)
			break
		}
		if strings.HasPrefix(a, "-") && len(a) > 1 {
			flags = append(flags, a)
			if !strings.Contains(a, "=") && i+1 < len(args) && !strings.HasPrefix(args[i+1], "-") {
				i++
				flags = append(flags, args[i])
			}
		} else {
			pos = append(pos, a)
		}
	}
	return append(flags, pos...)
}

// Run dispatches vorteo-node subcommands.
func Run(args []string) error {
	if len(args) == 0 {
		printUsage()
		return nil
	}
	switch args[0] {
	case "version", "--version", "-V":
		fmt.Printf("vorteo-node %s (%s/%s, wire v%d)\n",
			daemon.BuildVersion, runtime.GOOS, runtime.GOARCH, protocol.WireVersion)
		return nil
	case "install":
		return cmdInstall(args[1:])
	case "upgrade":
		return cmdInstall(append([]string{"--upgrade"}, args[1:]...))
	case "repair":
		return cmdInstall(append([]string{"--repair"}, args[1:]...))
	case "uninstall":
		return cmdInstall(append([]string{"--uninstall"}, args[1:]...))
	case "init":
		return cmdInit(args[1:])
	case "link":
		return cmdLink(args[1:])
	case "unlink":
		return cmdUnlink(args[1:])
	case "peers":
		return cmdPeers(args[1:])
	case "serve":
		return cmdServe(args[1:])
	case "status":
		return cmdStatus(args[1:])
	case "doctor":
		return cmdDoctor(args[1:])
	case "service":
		return cmdService(args[1:])
	case "audit":
		return cmdAudit(args[1:])
	case "manifest":
		return cmdManifest(args[1:])
	case "update":
		return cmdUpdate(args[1:])
	case "-h", "--help", "help":
		printUsage()
		return nil
	default:
		return fmt.Errorf("unknown subcommand %q (run `vorteo-node help`)", args[0])
	}
}

func printUsage() {
	fmt.Println(`Usage: vorteo-node <command> [options]

  install    Interactive / automated setup, in-place upgrade, repair, or --demo preview
  upgrade    Upgrade an installed Node in place while preserving identity and peers
  repair     Refresh service registration and verify live Node health
  uninstall  Stop and unregister the background Node service
  init       Initialize private state directory and ECDSA P-256 Node identity
  link       Link this Node to a Vorteo Host using a Settings pairing token
  unlink     Immediately revoke a linked Vorteo Host
  peers      List linked Vorteo Hosts and their local grants
  serve      Run the Node daemon (inbound mTLS + outbound reverse-dial)
  status     Print local Node identity, profile, telemetry, governor, and audit head
  doctor     Check permissions, Tailscale key expiry, Steward governor, and live health
  service    Generate a launchd plist (macOS) or systemd unit (Linux)
  audit      Verify an exported audit log against node.crt and head.json checkpoint
  manifest   Sign or verify Ed25519 release channel manifests (CI helper)
  update     Check or apply signed self-updates with automatic rollback
  version    Print version and wire protocol info

Run 'vorteo-node install --help' for setup, upgrade, and --demo options.`)
}

func validateCapFlags(maxMem, maxCPU, maxDisk int) error {
	if !identity.ValidResourceCapPercent(maxMem) {
		return fmt.Errorf("invalid --max-memory-percent %d: use 10 to 100, or 0 for no cap", maxMem)
	}
	if !identity.ValidResourceCapPercent(maxCPU) {
		return fmt.Errorf("invalid --max-cpu-percent %d: use 10 to 100, or 0 for no cap", maxCPU)
	}
	if !identity.ValidDiskCapPercent(maxDisk) {
		return fmt.Errorf("invalid --max-disk-percent %d: use 50 to 100, or 0 for no cap", maxDisk)
	}
	return nil
}

func cmdInit(args []string) error {
	fs := flag.NewFlagSet("init", flag.ContinueOnError)
	stateDir := fs.String("state", defaultStateDir(), "absolute private state directory")
	name := fs.String("name", "", "human-friendly Node name")
	prof := fs.String("profile", string(protocol.ProfileFullUser), "execution profile: full-user | scoped-user")
	listen := fs.String("listen", "0.0.0.0:9443", "inbound mTLS listen address (or 'none' for outbound-only)")
	auditMode := fs.String("audit-mode", string(protocol.AuditModeBuffered), "audit mode: buffered | strict")
	channel := fs.String("channel", "beta", "update channel: beta | stable")
	roots := fs.String("roots", "", "comma-separated allowed directory roots (required for scoped-user)")
	pressureSock := fs.String("pressure-socket", "", "optional Unix socket path for external pressure hook (e.g. oMLX)")
	minFreeDisk := fs.String("min-free-disk", "", "minimum OS free-disk safety floor (e.g. 20G, 60GiB; 0 disables)")
	maxMem := fs.Int("max-memory-percent", 0, "cap job RAM at this percent of machine RAM (10-100; 0 leaves it uncapped)")
	maxCPU := fs.Int("max-cpu-percent", 0, "cap job CPU at this percent of cores (10-100; 0 leaves it uncapped)")
	maxDisk := fs.Int("max-disk-percent", 0, "refuse jobs once the disk is this percent full (50-100; 0 leaves it uncapped)")
	govKind := fs.String("governor", "", "optional host resource governor: none | steward | auto")
	govStatus := fs.String("governor-status-path", "", "optional override path for Steward host.json")
	govWrapCmd := fs.String("governor-wrap-cmd", "", "optional override path for steward-run wrapper")
	govWrapMin := fs.Int64("governor-wrap-min-mib", 0, "minimum MemoryMiB wrapped through steward-run (default 4096)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	resolvedProf := protocol.ExecutionProfile(strings.TrimSpace(*prof))
	if !resolvedProf.Valid() {
		return fmt.Errorf("invalid --profile %q: must be full-user or scoped-user (for shared multi-user machines, run one unprivileged full-user Node per OS user account)", *prof)
	}
	minFreeDiskBytes, err := sched.ParseByteSize(*minFreeDisk)
	if err != nil {
		return fmt.Errorf("invalid --min-free-disk: %w", err)
	}
	if err := validateCapFlags(*maxMem, *maxCPU, *maxDisk); err != nil {
		return err
	}
	resolvedGov := strings.ToLower(strings.TrimSpace(*govKind))
	if resolvedGov == "auto" {
		if governor.DetectSteward() {
			resolvedGov = "steward"
		} else {
			resolvedGov = "none"
		}
	}
	if resolvedGov != "" {
		if _, err := governor.New(governor.Config{
			Kind:        resolvedGov,
			StatusPath:  *govStatus,
			WrapCommand: *govWrapCmd,
			WrapMinMiB:  *govWrapMin,
		}); err != nil {
			return fmt.Errorf("invalid --governor: %w", err)
		}
	}
	var rootList []string
	for _, r := range strings.Split(*roots, ",") {
		if t := strings.TrimSpace(r); t != "" {
			rootList = append(rootList, t)
		}
	}
	cfg := identity.Config{
		Name:                *name,
		Profile:             resolvedProf,
		AuditMode:           protocol.AuditMode(*auditMode),
		ListenAddr:          *listen,
		UpdateChannel:       *channel,
		AllowedRoots:        rootList,
		PressureSocket:      *pressureSock,
		MinFreeDiskBytes:    minFreeDiskBytes,
		MaxMemoryPercent:    *maxMem,
		MaxCPUPercent:       *maxCPU,
		MaxDiskPercent:      *maxDisk,
		Governor:            resolvedGov,
		GovernorStatusPath:  *govStatus,
		GovernorWrapCommand: *govWrapCmd,
		GovernorWrapMinMiB:  *govWrapMin,
	}
	if cfg.PressureSocket == "" {
		cfg.PressureSocket = filepath.Join(*stateDir, "pressure.sock")
	}
	if runtime.GOOS == "darwin" && len(cfg.PressureSocket) >= 100 {
		fmt.Fprintf(os.Stderr, "warning: pressure socket path %q (%d bytes) is near or exceeds macOS's 104-byte Unix socket limit; consider passing --pressure-socket with a shorter path\n",
			cfg.PressureSocket, len(cfg.PressureSocket))
	}
	store, err := identity.Init(*stateDir, cfg)
	if err != nil {
		return err
	}
	out := map[string]any{
		"nodeId":      store.Config().NodeID,
		"name":        store.Config().Name,
		"profile":     store.Config().Profile,
		"governor":    store.Config().Governor,
		"fingerprint": store.FP,
		"stateDir":    store.Root,
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(out)
}

func cmdLink(args []string) error {
	fs := flag.NewFlagSet("link", flag.ContinueOnError)
	stateDir := fs.String("state", defaultStateDir(), "Node state directory")
	tenant := fs.String("tenant", "", "optional label/tenant identifier (defaults to hostId)")
	roots := fs.String("roots", "", "comma-separated allowed directory roots for this Host")
	defaultRoot := fs.String("default-root", "", "default working directory for this Host")
	caps := fs.String("capabilities", "", "comma-separated capabilities (defaults to profile-allowed set)")
	weight := fs.Float64("share-weight", 1.0, "advisory share weight")
	maxStorage := fs.String("max-storage", "", "optional soft storage guardrail (e.g. 100G, 250GiB; 0 = unlimited)")
	if err := fs.Parse(reorderFlagsFirst(args)); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return errors.New("usage: vorteo-node link <pairing-token> [flags]")
	}
	maxStorageBytes, err := sched.ParseByteSize(*maxStorage)
	if err != nil {
		return fmt.Errorf("invalid --max-storage: %w", err)
	}
	tok, err := protocol.DecodePairingToken(fs.Arg(0), time.Now())
	if err != nil {
		return err
	}
	store, err := identity.Open(*stateDir)
	if err != nil {
		return err
	}
	var rootList []string
	for _, r := range strings.Split(*roots, ",") {
		if t := strings.TrimSpace(r); t != "" {
			rootList = append(rootList, t)
		}
	}
	capsSpec := *caps
	if strings.TrimSpace(capsSpec) == "" {
		switch store.Config().Profile {
		case protocol.ProfileScopedUser:
			capsSpec = "fs:read,fs:write,transfer,telemetry"
		default:
			capsSpec = "exec,fs:read,fs:write,transfer,telemetry,drain,self_update"
		}
	}
	var capList []protocol.Capability
	for _, c := range strings.Split(capsSpec, ",") {
		if t := strings.TrimSpace(c); t != "" {
			if store.Config().Profile == protocol.ProfileScopedUser && protocol.Capability(t) == protocol.CapExec {
				return errors.New("cannot grant capability \"exec\" under scoped-user profile; use full-user")
			}
			capList = append(capList, protocol.Capability(t))
		}
	}
	grant := identity.PeerGrant{
		HostID:          tok.HostID,
		Label:           tok.HostLabel,
		Fingerprint:     tok.HostFingerprint,
		CertPEM:         tok.HostCertPEM,
		Endpoint:        tok.HostEndpoint,
		Direction:       tok.Direction,
		Tenant:          *tenant,
		AllowedRoots:    rootList,
		DefaultRoot:     *defaultRoot,
		Capabilities:    capList,
		ShareWeight:     *weight,
		MaxStorageBytes: maxStorageBytes,
	}
	if grant.Direction == "" {
		grant.Direction = "inbound"
	}
	if _, err := profile.Resolve(store.Config(), grant); err != nil {
		return fmt.Errorf("invalid grant for profile %s: %w", store.Config().Profile, err)
	}
	if err := store.ConsumePairingNonce(tok.Nonce, tok.ExpiresAt, time.Now()); err != nil {
		return fmt.Errorf("pairing token rejected: %w", err)
	}
	if err := store.AddOrUpdatePeer(grant); err != nil {
		return err
	}
	certPEM, err := store.CertPEM()
	if err != nil {
		return err
	}
	listenAddr := store.Config().ListenAddr
	reachableEndpoint := sys.ResolveReachableEndpoint(listenAddr)
	out := map[string]any{
		"linked":          true,
		"hostId":          grant.HostID,
		"hostFingerprint": grant.Fingerprint,
		"nodeId":          store.Config().NodeID,
		"name":            store.Config().Name,
		"nodeFingerprint": store.FP,
		"nodeCertPem":     string(certPEM),
		"profile":         store.Config().Profile,
		"listenAddr":      listenAddr,
		"endpoint":        reachableEndpoint,
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(out)
}

func cmdUnlink(args []string) error {
	fs := flag.NewFlagSet("unlink", flag.ContinueOnError)
	stateDir := fs.String("state", defaultStateDir(), "Node state directory")
	if err := fs.Parse(reorderFlagsFirst(args)); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return errors.New("usage: vorteo-node unlink <hostId|fingerprint>")
	}
	store, err := identity.Open(*stateDir)
	if err != nil {
		return err
	}
	revoked, err := store.RevokePeer(fs.Arg(0))
	if err != nil {
		return err
	}
	fmt.Printf("Revoked peer %s (%s)\n", revoked.HostID, revoked.Fingerprint[:12])
	return nil
}

func cmdPeers(args []string) error {
	fs := flag.NewFlagSet("peers", flag.ContinueOnError)
	stateDir := fs.String("state", defaultStateDir(), "Node state directory")
	if err := fs.Parse(args); err != nil {
		return err
	}
	store, err := identity.Open(*stateDir)
	if err != nil {
		return err
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(store.Peers())
}

func cmdServe(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	stateDir := fs.String("state", defaultStateDir(), "Node state directory")
	if err := fs.Parse(args); err != nil {
		return err
	}
	store, err := identity.Open(*stateDir)
	if err != nil {
		return err
	}
	d, err := daemon.New(store)
	if err != nil {
		return err
	}
	defer d.Close()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	sighupCh := make(chan os.Signal, 1)
	signal.Notify(sighupCh, syscall.SIGHUP)
	defer signal.Stop(sighupCh)
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case <-sighupCh:
				if err := d.ReloadPeers(); err != nil {
					fmt.Fprintf(os.Stderr, "vorteo-node: SIGHUP peer reload failed: %v\n", err)
				} else {
					fmt.Fprintf(os.Stderr, "vorteo-node: reloaded peers.json (%d active peers)\n", len(store.ActivePeers()))
				}
			}
		}
	}()

	govLabel := d.Scheduler.GovernorName()
	if govLabel == "" {
		govLabel = "none"
	}
	fmt.Fprintf(os.Stderr, "vorteo-node %s listening on %s (profile=%s, governor=%s, fp=%s)\n",
		daemon.BuildVersion, store.Config().ListenAddr, store.Config().Profile, govLabel, store.FP[:16])
	return d.Serve(ctx)
}

func cmdStatus(args []string) error {
	fs := flag.NewFlagSet("status", flag.ContinueOnError)
	stateDir := fs.String("state", defaultStateDir(), "Node state directory")
	if err := fs.Parse(args); err != nil {
		return err
	}
	store, err := identity.Open(*stateDir)
	if err != nil {
		return err
	}
	cfg := store.Config()
	tel := sys.CollectTelemetry(store.Root)
	tel.Governor = cfg.Governor
	out := map[string]any{
		"nodeId":       cfg.NodeID,
		"name":         cfg.Name,
		"version":      daemon.BuildVersion,
		"wireVersion":  protocol.WireVersion,
		"profile":      cfg.Profile,
		"governor":     cfg.Governor,
		"auditMode":    cfg.AuditMode,
		"channel":      cfg.UpdateChannel,
		"fingerprint":  store.FP,
		"listenAddr":   cfg.ListenAddr,
		"activePeers":  len(store.ActivePeers()),
		"telemetry":    tel,
		"toolchains":   sys.ProbeToolchains(),
		"tailscaleKey": sys.ProbeTailscaleKey(),
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(out)
}

func normalizeLoopbackDialAddr(listenAddr string) (string, error) {
	addr := strings.TrimSpace(listenAddr)
	if addr == "" || addr == "none" {
		return "", errors.New("inbound listener is disabled (listenAddr is empty or none)")
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return "", fmt.Errorf("invalid listenAddr %q: %w", listenAddr, err)
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	return net.JoinHostPort(host, port), nil
}

func probeLiveHealth(store *identity.Store, timeout time.Duration) (*daemon.HealthResponse, error) {
	cfg := store.Config()
	dialAddr, err := normalizeLoopbackDialAddr(cfg.ListenAddr)
	if err != nil {
		return nil, err
	}
	certPEM, err := store.CertPEM()
	if err != nil {
		return nil, fmt.Errorf("read node certificate: %w", err)
	}
	tlsCfg, err := store.ClientTLSConfig(store.FP, certPEM)
	if err != nil {
		return nil, fmt.Errorf("build self-pinned TLS config: %w", err)
	}
	client := &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			TLSClientConfig: tlsCfg,
		},
	}
	defer client.CloseIdleConnections()
	resp, err := client.Get("https://" + dialAddr + "/v1/health")
	if err != nil {
		return nil, fmt.Errorf("dial live node at %s: %w", dialAddr, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	if err != nil {
		return nil, fmt.Errorf("read live health response: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("live health returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var health daemon.HealthResponse
	if err := json.Unmarshal(body, &health); err != nil {
		return nil, fmt.Errorf("decode live health JSON: %w", err)
	}
	if !health.OK {
		return nil, errors.New("live node reported ok=false")
	}
	if health.NodeID != cfg.NodeID {
		return nil, fmt.Errorf("live node nodeId mismatch (expected %s, got %s)", cfg.NodeID, health.NodeID)
	}
	if health.Fingerprint != store.FP {
		return nil, fmt.Errorf("live node fingerprint mismatch (expected %s, got %s)", store.FP, health.Fingerprint)
	}
	if health.Profile != cfg.Profile {
		return nil, fmt.Errorf("live node profile mismatch (expected %s, got %s)", cfg.Profile, health.Profile)
	}
	return &health, nil
}

func cmdDoctor(args []string) error {
	fs := flag.NewFlagSet("doctor", flag.ContinueOnError)
	stateDir := fs.String("state", defaultStateDir(), "Node state directory")
	live := fs.Bool("live", false, "verify a live serving node matches on-disk identity and profile")
	expectProfile := fs.String("expect-profile", "", "require node profile to match this value")
	timeout := fs.Duration("timeout", 5*time.Second, "timeout for live health probe")
	if err := fs.Parse(args); err != nil {
		return err
	}
	warnings := []string{}
	hardErrors := []string{}
	store, err := identity.Open(*stateDir)
	if err != nil {
		return fmt.Errorf("state check failed: %w", err)
	}
	cfg := store.Config()
	if keyInfo, err := os.Lstat(store.Path("node.key")); err == nil {
		if keyInfo.Mode().Perm()&0o077 != 0 {
			msg := fmt.Sprintf("node.key permissions %04o are too permissive; run chmod 0600 on node.key", keyInfo.Mode().Perm())
			warnings = append(warnings, msg)
			hardErrors = append(hardErrors, msg)
		}
	}
	if *expectProfile != "" && string(cfg.Profile) != *expectProfile {
		hardErrors = append(hardErrors, fmt.Sprintf("configured profile %q does not match expected profile %q", cfg.Profile, *expectProfile))
	}
	if runtime.GOOS == "darwin" {
		if cfg.PressureSocket != "" && len(cfg.PressureSocket) >= 100 {
			warnings = append(warnings, fmt.Sprintf("pressure socket path %q (%d bytes) is near or exceeds macOS's 104-byte Unix socket limit; configure a shorter pressureSocket path", cfg.PressureSocket, len(cfg.PressureSocket)))
		}
		for _, r := range cfg.AllowedRoots {
			if profile.IsMacOSTCCProtected(r) {
				warnings = append(warnings, fmt.Sprintf("allowed root %s is macOS TCC-protected (Desktop/Documents/Downloads); background jobs may fail without Full Disk Access", r))
			}
		}
	}
	ts := sys.ProbeTailscaleKey()
	if ts == nil {
		warnings = append(warnings, "tailscale CLI not detected; ensure Tailscale is installed for private LAN/WAN connectivity")
	} else if ts.Warning != "" {
		warnings = append(warnings, ts.Warning)
	}
	var shellStart *protocol.ShellStartInfo
	if cfg.Profile == protocol.ProfileFullUser {
		shellStart = sys.ShellStartProbe{}.Run(context.Background())
		if shellStart != nil && shellStart.Warning != "" {
			warnings = append(warnings, shellStart.Warning)
		}
	}
	if len(store.ActivePeers()) == 0 {
		warnings = append(warnings, "no active linked Vorteo Hosts yet; run `vorteo-node link <token>`")
	}
	if cfg.Governor == "steward" {
		if gov, gErr := governor.New(governor.Config{
			Kind:        cfg.Governor,
			StatusPath:  cfg.GovernorStatusPath,
			WrapCommand: cfg.GovernorWrapCommand,
			WrapMinMiB:  cfg.GovernorWrapMinMiB,
		}); gErr == nil {
			if _, ok := gov.Snapshot(0); !ok {
				warnings = append(warnings, "governor=steward is configured, but host.json is missing or stale (>30s); falling back to local telemetry")
			}
		}
	} else if governor.DetectSteward() {
		warnings = append(warnings, "Steward detected on this machine; consider enabling --governor steward for shared RAM coordination")
	}

	var liveHealth *daemon.HealthResponse
	var liveError string
	liveReachable := false
	if *live {
		h, probeErr := probeLiveHealth(store, *timeout)
		if probeErr != nil {
			liveError = probeErr.Error()
			hardErrors = append(hardErrors, probeErr.Error())
		} else {
			liveHealth = h
			liveReachable = true
			if *expectProfile != "" && string(h.Profile) != *expectProfile {
				hardErrors = append(hardErrors, fmt.Sprintf("live node profile %q does not match expected profile %q", h.Profile, *expectProfile))
			}
		}
	}

	ok := len(hardErrors) == 0 && ((*live && liveReachable) || (!*live && len(warnings) == 0))
	report := map[string]any{
		"ok":            ok,
		"healthy":       len(hardErrors) == 0,
		"liveReachable": liveReachable,
		"nodeId":        cfg.NodeID,
		"fingerprint":   store.FP,
		"version":       daemon.BuildVersion,
		"profile":       cfg.Profile,
		"governor":      cfg.Governor,
		"listenAddr":    cfg.ListenAddr,
		"os":            sys.OSName(),
		"arch":          sys.ArchName(),
		"toolchains":    sys.ProbeToolchains(),
		"tailscaleKey":  ts,
		"shellStart":    shellStart,
		"errors":        hardErrors,
		"warnings":      warnings,
	}
	if liveHealth != nil {
		report["live"] = liveHealth
	}
	if liveError != "" {
		report["liveError"] = liveError
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(report); err != nil {
		return err
	}
	if (*live || *expectProfile != "") && !ok {
		return fmt.Errorf("doctor verification failed: %s", strings.Join(hardErrors, "; "))
	}
	return nil
}

func cmdService(args []string) error {
	fs := flag.NewFlagSet("service", flag.ContinueOnError)
	stateDir := fs.String("state", defaultStateDir(), "Node state directory")
	binPath := fs.String("binary", "", "path to vorteo-node binary (defaults to current executable)")
	userName := fs.String("user", "", "service user account")
	groupName := fs.String("group", "", "service primary group (e.g. staff on macOS)")
	homeDir := fs.String("home", "", "explicit HOME environment variable for headless LaunchDaemon / systemd")
	tmpDir := fs.String("tmpdir", "", "explicit TMPDIR environment variable (e.g. inside an APFS quota volume)")
	systemWide := fs.Bool("system", false, "generate system-wide daemon unit instead of user agent")
	if err := fs.Parse(args); err != nil {
		return err
	}
	bin := *binPath
	if bin == "" {
		var err error
		bin, err = os.Executable()
		if err != nil {
			return err
		}
	}
	unit, err := sys.RenderServiceUnit(sys.ServiceSpec{
		BinaryPath: bin,
		StateDir:   *stateDir,
		User:       *userName,
		Group:      *groupName,
		HomeDir:    *homeDir,
		TmpDir:     *tmpDir,
		SystemWide: *systemWide,
	})
	if err != nil {
		return err
	}
	_, err = os.Stdout.WriteString(unit)
	return err
}

// cmdAudit is a fixed contract. Nodes already in use run `audit verify --cert --log --checkpoint` on
// a downloaded version and install it only if it exits 0, so renaming the command or a flag, or
// failing on a log that a Node can open, stops every one of them from updating.
func cmdAudit(args []string) error {
	if len(args) < 1 || args[0] != "verify" {
		return errors.New("usage: vorteo-node audit verify --cert <node.crt> --log <events.jsonl> [--checkpoint <head.json>]")
	}
	fs := flag.NewFlagSet("audit verify", flag.ContinueOnError)
	cert := fs.String("cert", "", "path to node.crt")
	logPath := fs.String("log", "", "path to events.jsonl")
	ckpt := fs.String("checkpoint", "", "optional path to trusted head.json checkpoint")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	last, err := audit.VerifyFiles(*cert, *logPath, *ckpt)
	if err != nil {
		return err
	}
	fmt.Printf("OK: verified %d signed records (head=%s)\n", last.Record.Sequence, last.ID())
	return nil
}

func cmdManifest(args []string) error {
	if len(args) < 1 {
		return errors.New("usage: vorteo-node manifest <keygen|sign|verify>")
	}
	switch args[0] {
	case "keygen":
		pub, priv, err := ed25519.GenerateKey(nil)
		if err != nil {
			return err
		}
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(map[string]string{
			"publicKeyHex":  hex.EncodeToString(pub),
			"privateKeyHex": hex.EncodeToString(priv),
		})
	case "sign":
		fs := flag.NewFlagSet("manifest sign", flag.ContinueOnError)
		keyHex := fs.String("key", os.Getenv("VORTEO_NODE_RELEASE_KEY"), "Ed25519 private key hex")
		channel := fs.String("channel", "beta", "release channel")
		version := fs.String("version", "", "release version")
		artifactsPath := fs.String("artifacts", "", "JSON file mapping os/arch -> {url,sha256,size}")
		companionsPath := fs.String("companions", "", "optional JSON file mapping os/arch -> companion {url,sha256,size}")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		privBytes, err := hex.DecodeString(strings.TrimSpace(*keyHex))
		if err != nil || len(privBytes) != ed25519.PrivateKeySize {
			return errors.New("invalid Ed25519 private key hex")
		}
		var arts map[string]updater.Artifact
		if err := identity.LoadJSON(*artifactsPath, &arts); err != nil {
			return err
		}
		var companions map[string]updater.Artifact
		if strings.TrimSpace(*companionsPath) != "" {
			if err := identity.LoadJSON(*companionsPath, &companions); err != nil {
				return err
			}
		}
		sm, err := updater.SignManifest(updater.ManifestPayload{
			Channel:            *channel,
			Version:            *version,
			WireVersion:        protocol.WireVersion,
			PublishedAt:        time.Now().Unix(),
			Artifacts:          arts,
			CompanionArtifacts: companions,
		}, ed25519.PrivateKey(privBytes))
		if err != nil {
			return err
		}
		enc := json.NewEncoder(os.Stdout)
		enc.SetEscapeHTML(false)
		return enc.Encode(sm)
	case "verify":
		fs := flag.NewFlagSet("manifest verify", flag.ContinueOnError)
		pubHex := fs.String("pub", "", "Ed25519 public key hex")
		manifestPath := fs.String("manifest", "", "signed manifest JSON file")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		pub, err := updater.ParseHexPubKey(*pubHex)
		if err != nil {
			return err
		}
		var sm updater.SignedManifest
		if err := identity.LoadJSON(*manifestPath, &sm); err != nil {
			return err
		}
		p, err := updater.VerifyManifest(sm, pub)
		if err != nil {
			return err
		}
		fmt.Printf("OK: channel=%s version=%s wire=%d artifacts=%d\n", p.Channel, p.Version, p.WireVersion, len(p.Artifacts))
		return nil
	default:
		return fmt.Errorf("unknown manifest subcommand %q", args[0])
	}
}

func cmdUpdate(args []string) error {
	if len(args) < 1 {
		return errors.New("usage: vorteo-node update <check|apply|confirm> [--state ...] [--manifest-url ...] [--pub ...] [--rollback-ttl 60s]")
	}
	sub := args[0]
	fs := flag.NewFlagSet("update", flag.ContinueOnError)
	stateDir := fs.String("state", defaultStateDir(), "Node state directory")
	manifestURL := fs.String("manifest-url", "", "signed manifest URL")
	pubHex := fs.String("pub", "", "Ed25519 public key hex")
	rollbackTTL := fs.Duration("rollback-ttl", 60*time.Second, "health check timeout before automatic rollback")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	if sub == "confirm" {
		return daemon.RunDetachedUpdateConfirm(context.Background(), *stateDir, nil)
	}
	store, err := identity.Open(*stateDir)
	if err != nil {
		return err
	}
	cfg := store.Config()
	url := *manifestURL
	if url == "" {
		url = cfg.UpdateManifestURL
	}
	pk := *pubHex
	if pk == "" {
		pk = cfg.UpdatePublicKey
	}
	if pk == "" {
		pk = daemon.DefaultUpdatePublicKey
	}
	// Say which one is missing: a release build carries its key, so there it is only the URL.
	if pk == "" {
		return errors.New("no update public key: this build has none compiled in and config.json sets none; pass --pub <hex>")
	}
	if url == "" {
		return errors.New("no manifest URL: pass --manifest-url <release>/beta.json (or stable.json), or set updateManifestUrl in config.json")
	}
	pub, err := updater.ParseHexPubKey(pk)
	if err != nil {
		return err
	}
	sm, err := updater.FetchSignedManifest(context.Background(), nil, url)
	if err != nil {
		return err
	}
	payload, err := updater.VerifyManifest(sm, pub)
	if err != nil {
		return err
	}
	if cfg.UpdateChannel != "" && payload.Channel != cfg.UpdateChannel {
		return fmt.Errorf("manifest channel %q does not match configured channel %q", payload.Channel, cfg.UpdateChannel)
	}
	if sub == "check" {
		enc := json.NewEncoder(os.Stdout)
		enc.SetEscapeHTML(false)
		enc.SetIndent("", "  ")
		return enc.Encode(map[string]any{
			"currentVersion": daemon.BuildVersion,
			"latestVersion":  payload.Version,
			"channel":        payload.Channel,
			"updateNeeded":   updater.CompareVersions(payload.Version, daemon.BuildVersion) > 0,
		})
	}
	if sub == "apply" {
		var lastPublishedAt int64
		if prev, err := updater.LoadLastUpdate(store.Root); err == nil && !prev.RolledBack {
			lastPublishedAt = prev.NewPublishedAt
		}
		currentLink := store.Path("current")
		serviceRestarted := false
		mgr := &updater.Manager{
			ReleasesDir:     store.Path("releases"),
			CurrentLink:     currentLink,
			PrevLink:        store.Path("previous"),
			PubKey:          pub,
			ExpectedChannel: cfg.UpdateChannel,
			CurrentVersion:  daemon.BuildVersion,
			LastPublishedAt: lastPublishedAt,
			RollbackTTL:     *rollbackTTL,
			RestartFn: func() error {
				restarted, err := sys.RestartRegisteredService()
				serviceRestarted = restarted
				return err
			},
			HealthFn: func(ctx context.Context) error {
				out, err := exec.CommandContext(ctx, currentLink, "version").CombinedOutput()
				if err != nil {
					return fmt.Errorf("new binary version check failed: %w (%s)", err, strings.TrimSpace(string(out)))
				}
				s := string(out)
				if !strings.Contains(s, "vorteo-worker ") && !strings.Contains(s, "vorteo-node ") {
					return fmt.Errorf("unexpected version output: %q", strings.TrimSpace(s))
				}
				if serviceRestarted {
					if err := sys.CheckRegisteredServiceRunning(ctx); err != nil {
						return err
					}
				}
				return nil
			},
		}
		res, err := mgr.ApplyFromManifest(context.Background(), sm, "")
		_ = updater.PersistPendingUpdate(store.Root, res)
		if err != nil {
			return err
		}
		// What happened to the menu bar or tray app, on stderr so the JSON result stays as it was.
		if comp := updater.LoadCompanionSync(store.Root); comp != nil && comp.TargetVersion == res.NewVersion {
			fmt.Fprintf(os.Stderr, "Companion app: %s (%s)\n", comp.State, comp.Note)
		}
		enc := json.NewEncoder(os.Stdout)
		enc.SetEscapeHTML(false)
		enc.SetIndent("", "  ")
		return enc.Encode(res)
	}
	return fmt.Errorf("unknown update subcommand %q", sub)
}
