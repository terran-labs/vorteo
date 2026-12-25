package cli

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/banner"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/daemon"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/governor"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/identity"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/protocol"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/sched"
	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/sys"
)

type installStep struct {
	ID     string
	Label  string
	Status string // pending | running | done | warn | failed
	Detail string
}

type agentQuestion struct {
	ID      string   `json:"id"`
	Prompt  string   `json:"prompt"`
	Options []string `json:"options,omitempty"`
	Default string   `json:"default,omitempty"`
	Flag    string   `json:"flag"`
}

func printInstallHelp() {
	fmt.Println(`Vorteo Node Installer: zero-root, mTLS-pinned burst and remote execution daemon

Usage: vorteo-node install [options]

Modes:
  (default)             Interactive setup (or in-place upgrade if already installed)
  --yes, -y             Accept smart defaults without prompting
  --non-interactive     Emit structured agent questions and exit 3 when input is needed
  --demo                Preview the animated installer without touching files or services
  --upgrade             Upgrade an existing Node in place (preserves identity, peers, audit)
  --repair              Refresh OS background service registration and verify live health
  --uninstall           Stop and unregister the background Node service (keeps state dir)
  --purge               With --uninstall, also remove the Node state directory

Configuration:
  --state <dir>         Private state directory (default: ~/.vorteo-node)
  --name <label>        Human-friendly Node name (default: machine hostname)
  --profile <mode>      full-user (default, shell + files) | scoped-user (files only)
  --roots <dirs>        Comma-separated allowed directories (required for scoped-user)
  --listen <addr>       Inbound mTLS address (default: 0.0.0.0:9443, or 'none' for outbound)
  --governor <mode>     auto (default: enables steward if detected) | steward | none
  --min-free-disk <sz>  OS free-disk safety floor (e.g. 20G, 60GiB; 0 disables)
  --channel <ch>        Update channel: beta (default) | stable
  --pair <token>        Immediately link to a Vorteo Host using a vnode1.* pairing token
  --no-service          Skip LaunchAgent / systemd user service registration
  -h, --help            Show this help

Examples:
  vorteo-node install --demo
  vorteo-node install --yes
  vorteo-node install --yes --governor steward --pair vnode1.<token>
  vorteo-node install --upgrade --yes`)
}

func cmdInstall(args []string) error {
	for _, a := range args {
		if a == "-h" || a == "--help" {
			printInstallHelp()
			return nil
		}
	}

	fs := flag.NewFlagSet("install", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	stateDir := fs.String("state", defaultStateDir(), "private state directory")
	name := fs.String("name", "", "human-friendly Node name")
	prof := fs.String("profile", "", "execution profile: full-user | scoped-user")
	roots := fs.String("roots", "", "comma-separated allowed directory roots")
	listen := fs.String("listen", "", "inbound mTLS listen address")
	govKind := fs.String("governor", "auto", "host resource governor: auto | steward | none")
	minFreeDisk := fs.String("min-free-disk", "", "minimum OS free-disk safety floor")
	maxMem := fs.Int("max-memory-percent", -1, "cap job RAM at this percent of machine RAM (10-100; 0 clears the cap)")
	maxCPU := fs.Int("max-cpu-percent", -1, "cap job CPU at this percent of cores (10-100; 0 clears the cap)")
	maxDisk := fs.Int("max-disk-percent", -1, "refuse jobs once the disk is this percent full (50-100; 0 clears the cap)")
	channel := fs.String("channel", "beta", "update channel: beta | stable")
	pairToken := fs.String("pair", "", "optional vnode1.* pairing token")
	yes := fs.Bool("yes", false, "accept smart defaults without prompting")
	yesShort := fs.Bool("y", false, "shorthand for --yes")
	nonInteractive := fs.Bool("non-interactive", false, "emit agent-mode questions and exit 3 when input is needed")
	demo := fs.Bool("demo", false, "preview the installer animation and steps without making changes")
	upgrade := fs.Bool("upgrade", false, "upgrade existing Node in place")
	repair := fs.Bool("repair", false, "refresh service registration and verify health")
	uninstall := fs.Bool("uninstall", false, "stop and unregister background service")
	purge := fs.Bool("purge", false, "remove state directory during --uninstall")
	noService := fs.Bool("no-service", false, "skip OS service registration")
	if err := fs.Parse(args); err != nil {
		return err
	}

	autoYes := *yes || *yesShort
	color := banner.UseColor()
	interactiveTTY := banner.IsTTY(os.Stdin) && banner.IsTTY(os.Stdout) && !*nonInteractive

	if *demo {
		return runInstallDemo(color, interactiveTTY)
	}
	if *uninstall {
		return runInstallUninstall(*stateDir, *purge, color)
	}

	// Detect existing installation for in-place upgrade awareness.
	// Fail closed if config.json or node.key already exists on disk and Open fails
	// (for example legacy multi-tenant-system, permissive dir mode, or corrupt peers.json).
	hasExistingFiles := pathExists(filepath.Join(*stateDir, "config.json")) || pathExists(filepath.Join(*stateDir, "node.key"))
	existingStore, existingErr := identity.Open(*stateDir)
	isExisting := existingErr == nil
	if !isExisting && hasExistingFiles {
		return fmt.Errorf("refusing to overwrite existing Node state at %s: %w", *stateDir, existingErr)
	}
	if (*upgrade || *repair) && !isExisting {
		return fmt.Errorf("no existing Node found at %s (run `vorteo-node install` first)", *stateDir)
	}

	stewardDetected := governor.DetectSteward()
	tsIP := detectTailscaleIPv4()

	// Resolve requested profile / governor / listen values.
	resolvedProf := strings.TrimSpace(*prof)
	if resolvedProf == "" && isExisting {
		resolvedProf = string(existingStore.Config().Profile)
	}
	resolvedGov := strings.ToLower(strings.TrimSpace(*govKind))
	if resolvedGov == "" || resolvedGov == "auto" {
		if isExisting && existingStore.Config().Governor != "" {
			resolvedGov = existingStore.Config().Governor
		} else if stewardDetected {
			resolvedGov = "steward"
		} else {
			resolvedGov = "none"
		}
	}
	resolvedListen := strings.TrimSpace(*listen)
	if resolvedListen == "" {
		if isExisting && existingStore.Config().ListenAddr != "" {
			resolvedListen = existingStore.Config().ListenAddr
		} else {
			resolvedListen = "0.0.0.0:9443"
		}
	}
	resolvedRoots := strings.TrimSpace(*roots)

	// Non-TTY / agent mode: never silently choose a profile or bind address without --yes or explicit flags.
	if !interactiveTTY && !autoYes && !isExisting && resolvedProf == "" {
		if *nonInteractive {
			qs := []agentQuestion{
				{
					ID:      "profile",
					Prompt:  "Choose Node execution profile: full-user (shell + files as your OS user) or scoped-user (files only inside allowed roots)",
					Options: []string{"full-user", "scoped-user"},
					Default: "full-user",
					Flag:    "--profile",
				},
				{
					ID:      "governor",
					Prompt:  "Choose host resource governor (steward reads /Library/Steward/run/guard/host.json and wraps >=4 GiB jobs with steward-run)",
					Options: []string{"steward", "none"},
					Default: resolvedGov,
					Flag:    "--governor",
				},
			}
			fmt.Println("VORTEO_QUESTIONS_BEGIN")
			for _, q := range qs {
				raw, _ := json.Marshal(q)
				fmt.Printf("VORTEO_QUESTION %s\n", string(raw))
			}
			fmt.Println("VORTEO_QUESTIONS_END")
			return &ExitError{Code: 3}
		}
		return errors.New("non-interactive install requires an explicit execution profile: pass --profile full-user (or --profile scoped-user --roots <dirs>), or --yes to accept full-user")
	}

	// Render Matrix collider banner header.
	renderHeaderBanner(color, interactiveTTY, isExisting, existingStore, tsIP, stewardDetected)

	// Interactive TTY prompts when not --yes and not purely upgrading/repairing.
	if interactiveTTY && !autoYes && !*upgrade && !*repair && !isExisting {
		reader := bufio.NewReader(os.Stdin)
		if resolvedProf == "" {
			fmt.Printf("\n%s\n", banner.Bright("Execution profile:", color))
			fmt.Printf("  1) %s  (run commands + access files as %s, recommended for personal machines and Steward accounts)\n",
				banner.Green("full-user", color), currentUsername())
			fmt.Printf("  2) %s (file access only inside explicit directories; remote commands disabled)\n",
				banner.Dim("scoped-user", color))
			ans := promptLine(reader, "Choose profile [1/2]", "1")
			if ans == "2" || strings.EqualFold(ans, "scoped-user") {
				resolvedProf = string(protocol.ProfileScopedUser)
				if resolvedRoots == "" {
					home, _ := os.UserHomeDir()
					resolvedRoots = promptLine(reader, "Allowed roots (comma-separated)", filepath.Join(home, "vorteo-work"))
				}
			} else {
				resolvedProf = string(protocol.ProfileFullUser)
			}
		}
		if *govKind == "auto" && stewardDetected {
			ans := promptLine(reader, "Steward detected on this machine. Enable --governor steward? [Y/n]", "y")
			if strings.HasPrefix(strings.ToLower(ans), "n") {
				resolvedGov = "none"
			} else {
				resolvedGov = "steward"
			}
		}
		if *pairToken == "" {
			tok := promptLine(reader, "Optional Vorteo Host pairing token (vnode1..., press Enter to link later)", "")
			*pairToken = tok
		}
	}

	if resolvedProf == "" {
		resolvedProf = string(protocol.ProfileFullUser)
	}
	profVal := protocol.ExecutionProfile(resolvedProf)
	if !profVal.Valid() {
		return fmt.Errorf("invalid --profile %q: must be full-user or scoped-user", resolvedProf)
	}
	if profVal == protocol.ProfileScopedUser && resolvedRoots == "" && (!isExisting || len(existingStore.Config().AllowedRoots) == 0) {
		return errors.New("refusing --profile scoped-user without explicit --roots <comma-separated-dirs>")
	}
	if _, err := governor.New(governor.Config{Kind: resolvedGov}); err != nil {
		return fmt.Errorf("invalid --governor %q: %w", resolvedGov, err)
	}
	minFreeDiskBytes, err := sched.ParseByteSize(*minFreeDisk)
	if err != nil {
		return fmt.Errorf("invalid --min-free-disk: %w", err)
	}
	// -1 means the flag was not given: keep whatever an existing Node already has.
	if err := validateCapFlags(max(*maxMem, 0), max(*maxCPU, 0), max(*maxDisk, 0)); err != nil {
		return err
	}

	steps := []installStep{
		{ID: "env", Label: "Inspect environment & existing Node state", Status: "pending"},
		{ID: "state", Label: "Initialize / preserve cryptographic identity & config", Status: "pending"},
		{ID: "service", Label: "Register background system service", Status: "pending"},
		{ID: "pair", Label: "Host pairing & live health verification", Status: "pending"},
	}
	if *noService {
		steps[2].Label = "Background service registration (skipped via --no-service)"
	}

	// Step 1: Environment check
	steps[0].Status = "done"
	envNote := fmt.Sprintf("%s/%s · profile=%s · governor=%s", runtime.GOOS, runtime.GOARCH, profVal, resolvedGov)
	if tsIP != "" {
		envNote += " · tailscale=" + tsIP
	}
	steps[0].Detail = envNote
	printStepLine(steps[0], color)

	// Step 2: Init or preserve existing config/identity
	var store *identity.Store
	if !isExisting {
		var rootList []string
		for _, r := range strings.Split(resolvedRoots, ",") {
			if t := strings.TrimSpace(r); t != "" {
				rootList = append(rootList, t)
			}
		}
		cfg := identity.Config{
			Name:             *name,
			Profile:          profVal,
			AuditMode:        protocol.AuditModeBuffered,
			ListenAddr:       resolvedListen,
			UpdateChannel:    *channel,
			AllowedRoots:     rootList,
			PressureSocket:   filepath.Join(*stateDir, "pressure.sock"),
			MinFreeDiskBytes: minFreeDiskBytes,
			MaxMemoryPercent: max(*maxMem, 0),
			MaxCPUPercent:    max(*maxCPU, 0),
			MaxDiskPercent:   max(*maxDisk, 0),
			Governor:         resolvedGov,
		}
		store, err = identity.Init(*stateDir, cfg)
		if err != nil {
			steps[1].Status = "failed"
			steps[1].Detail = err.Error()
			printStepLine(steps[1], color)
			return err
		}
		steps[1].Status = "done"
		steps[1].Detail = fmt.Sprintf("nodeId=%s · fp=%s", store.Config().NodeID, store.FP[:16])
	} else {
		store = existingStore
		cfg := store.Config()
		if cfg.Profile != profVal {
			return fmt.Errorf("existing Node at %s uses profile %q, not requested %q", *stateDir, cfg.Profile, profVal)
		}
		// Enforce 0600 on private key during repair/upgrade.
		_ = os.Chmod(store.Path("node.key"), 0600)
		// Persist governor or min-free-disk update cleanly if explicitly changed.
		updated := false
		if *govKind != "" && *govKind != "auto" && cfg.Governor != resolvedGov {
			cfg.Governor = resolvedGov
			updated = true
		}
		if *minFreeDisk != "" && cfg.MinFreeDiskBytes != minFreeDiskBytes {
			cfg.MinFreeDiskBytes = minFreeDiskBytes
			updated = true
		}
		for _, c := range []struct {
			flag  int
			field *int
		}{{*maxMem, &cfg.MaxMemoryPercent}, {*maxCPU, &cfg.MaxCPUPercent}, {*maxDisk, &cfg.MaxDiskPercent}} {
			if c.flag >= 0 && *c.field != c.flag {
				*c.field = c.flag
				updated = true
			}
		}
		if updated {
			if err := store.UpdateConfig(func(next *identity.Config) error {
				next.Governor = cfg.Governor
				next.MinFreeDiskBytes = cfg.MinFreeDiskBytes
				next.MaxMemoryPercent = cfg.MaxMemoryPercent
				next.MaxCPUPercent = cfg.MaxCPUPercent
				next.MaxDiskPercent = cfg.MaxDiskPercent
				return nil
			}); err != nil {
				return fmt.Errorf("update node config: %w", err)
			}
		}
		steps[1].Status = "done"
		steps[1].Detail = fmt.Sprintf("preserved identity %s (%d active peers, audit intact)", store.FP[:16], len(store.ActivePeers()))
	}
	printStepLine(steps[1], color)

	// Step 3: Background service registration
	serviceLive := false
	if *noService {
		steps[2].Status = "done"
		steps[2].Detail = "skipped (--no-service)"
		printStepLine(steps[2], color)
	} else {
		detail, liveOK, svcErr := registerUserService(store)
		if svcErr != nil {
			steps[2].Status = "warn"
			steps[2].Detail = svcErr.Error()
		} else {
			steps[2].Status = "done"
			steps[2].Detail = detail
			serviceLive = liveOK
		}
		printStepLine(steps[2], color)
	}

	// Step 4: Optional pairing + live health verification
	if strings.TrimSpace(*pairToken) != "" {
		linkArgs := []string{"--state", store.Root, strings.TrimSpace(*pairToken)}
		if resolvedRoots != "" {
			linkArgs = append(linkArgs, "--roots", resolvedRoots)
		}
		if err := cmdLink(linkArgs); err != nil {
			steps[3].Status = "failed"
			steps[3].Detail = err.Error()
			printStepLine(steps[3], color)
			return err
		}
		// Signal running daemon to reload peers.json if live.
		if serviceLive {
			_, _ = sys.RestartRegisteredService()
		}
	}

	if serviceLive {
		var (
			liveHealth *daemon.HealthResponse
			liveErr    error
		)
		for i := 0; i < 10; i++ {
			liveHealth, liveErr = probeLiveHealth(store, 2*time.Second)
			if liveErr == nil {
				if daemon.BuildVersion != "" && daemon.BuildVersion != "dev" && liveHealth.Version != daemon.BuildVersion {
					liveErr = fmt.Errorf("live node serves version %q, expected %q", liveHealth.Version, daemon.BuildVersion)
				} else {
					break
				}
			}
			time.Sleep(350 * time.Millisecond)
		}
		if liveErr == nil {
			steps[3].Status = "done"
			steps[3].Detail = fmt.Sprintf("live mTLS health verified on %s (v%s)", store.Config().ListenAddr, liveHealth.Version)
		} else {
			steps[3].Status = "failed"
			steps[3].Detail = fmt.Sprintf("service health/version verification failed: %v", liveErr)
			printStepLine(steps[3], color)
			return fmt.Errorf("post-install live verification failed: %w", liveErr)
		}
	} else {
		steps[3].Status = "done"
		if len(store.ActivePeers()) > 0 {
			steps[3].Detail = fmt.Sprintf("%d Host(s) linked", len(store.ActivePeers()))
		} else {
			steps[3].Detail = "ready to link with your Vorteo Host"
		}
	}
	printStepLine(steps[3], color)
	if store.Config().Profile == protocol.ProfileFullUser {
		if step, ok := shellStartStep(sys.ShellStartProbe{}.Run(context.Background())); ok {
			printStepLine(step, color)
		}
	}

	// Summary & next step
	fmt.Println()
	fmt.Printf("%s %s\n", banner.Bright("Vorteo Node ready.", color), banner.Dim(fmt.Sprintf("v%s (%s/%s)", daemon.BuildVersion, runtime.GOOS, runtime.GOARCH), color))
	endpoint := sys.ResolveReachableEndpoint(store.Config().ListenAddr)
	fmt.Printf("  State:       %s\n", store.Root)
	fmt.Printf("  Fingerprint: %s\n", store.FP)
	fmt.Printf("  Endpoint:    %s\n", endpoint)
	if len(store.ActivePeers()) == 0 {
		fmt.Println()
		fmt.Printf("%s\n", banner.Green("Next step: connect to your Vorteo Host:", color))
		fmt.Println("  1. Open Settings -> System -> Nodes on your Vorteo Host and click \"Add node\".")
		fmt.Println("  2. Paste the command here:")
		fmt.Println("     vorteo-node link <pairing-token>")
	}
	return nil
}

func runInstallDemo(color, interactiveTTY bool) error {
	demoSteps := []installStep{
		{ID: "env", Label: "Inspect environment & Tailscale connectivity", Status: "pending"},
		{ID: "id", Label: "Generate ECDSA P-256 identity & signed audit chain", Status: "pending"},
		{ID: "gov", Label: "Configure HostGovernor (Steward headroom & RAM protection)", Status: "pending"},
		{ID: "svc", Label: "Register unprivileged LaunchAgent / systemd service", Status: "pending"},
		{ID: "live", Label: "Verify live mTLS /v1/health & fingerprint", Status: "pending"},
	}
	details := []string{
		fmt.Sprintf("%s/%s · zero-root full-user · tailscale ready", runtime.GOOS, runtime.GOARCH),
		"node_demo_94f1 · fp=7a3c9e12b84d01f6 (0600 key)",
		"steward host.json (<1 ms) + steward-run >=4 GiB wrap",
		"LaunchAgent / systemd user unit (KeepAlive)",
		"HTTP 200 OK · wire v1 · ready for vorteo-node link",
	}

	cols, rows := banner.TerminalSize()
	if interactiveTTY {
		start := time.Now()
		for phase := 0; phase < len(demoSteps); phase++ {
			demoSteps[phase].Status = "running"
			for frame := 0; frame < 4; frame++ {
				sec := time.Since(start).Seconds()
				fmt.Print("\x1b[2J\x1b[H")
				for _, line := range banner.ColliderFrame(sec, cols, rows, color, "N O D E") {
					fmt.Println(line)
				}
				fmt.Printf("\n  %s\n\n", banner.Dim("Demo mode: previewing Vorteo Node setup (no files or services modified)", color))
				for _, st := range demoSteps {
					printStepLine(st, color)
				}
				time.Sleep(110 * time.Millisecond)
			}
			demoSteps[phase].Status = "done"
			demoSteps[phase].Detail = details[phase]
		}
		fmt.Print("\x1b[2J\x1b[H")
	}

	for _, line := range banner.ColliderFrame(1.4, cols, rows, color, "N O D E") {
		fmt.Println(line)
	}
	fmt.Printf("\n  %s\n\n", banner.Dim("Demo mode: no files or services were modified", color))
	for i := range demoSteps {
		demoSteps[i].Status = "done"
		demoSteps[i].Detail = details[i]
		printStepLine(demoSteps[i], color)
	}
	fmt.Printf("\n%s\n", banner.Green("Run `vorteo-node install` to set up this machine for real.", color))
	return nil
}

func runInstallUninstall(stateDir string, purge, color bool) error {
	if runtime.GOOS == "darwin" {
		home, _ := os.UserHomeDir()
		plist := filepath.Join(home, "Library", "LaunchAgents", "com.terranlabs.vorteo.node.plist")
		_ = exec.Command("launchctl", "bootout", fmt.Sprintf("gui/%d/com.terranlabs.vorteo.node", os.Getuid())).Run()
		if err := os.Remove(plist); err == nil {
			fmt.Printf("  %s Removed LaunchAgent %s\n", banner.Green("✓", color), plist)
		}
	} else if runtime.GOOS == "linux" {
		home, _ := os.UserHomeDir()
		unit := filepath.Join(home, ".config", "systemd", "user", "vorteo-node.service")
		_ = exec.Command("systemctl", "--user", "disable", "--now", "vorteo-node.service").Run()
		if err := os.Remove(unit); err == nil {
			_ = exec.Command("systemctl", "--user", "daemon-reload").Run()
			fmt.Printf("  %s Removed systemd user service %s\n", banner.Green("✓", color), unit)
		}
		if removeLinuxTray(stateDir, home) {
			fmt.Printf("  %s Removed the desktop tray monitor and its login entry\n", banner.Green("✓", color))
		}
	}
	if purge {
		if err := os.RemoveAll(stateDir); err != nil {
			return fmt.Errorf("purge %s: %w", stateDir, err)
		}
		fmt.Printf("  %s Purged Node state directory %s\n", banner.Green("✓", color), stateDir)
	} else {
		fmt.Printf("  %s Preserved Node identity & audit logs at %s (pass --purge to delete)\n", banner.Green("✓", color), stateDir)
	}
	return nil
}

// removeLinuxTray undoes what `install-node.sh --tray` set up: the running tray, its XDG
// autostart entry, the command symlink beside the Node's, and the tray binary. A machine that
// never had the tray is left untouched. Reports whether anything was removed.
func removeLinuxTray(stateDir, home string) bool {
	trayDir := filepath.Join(stateDir, "tray")
	liveTray := filepath.Join(trayDir, "vorteo-node-tray")
	configHome := os.Getenv("XDG_CONFIG_HOME")
	if configHome == "" {
		configHome = filepath.Join(home, ".config")
	}
	autostart := filepath.Join(configHome, "autostart", "vorteo-node-tray.desktop")
	removed := false
	if _, err := os.Stat(liveTray); err == nil {
		// Stop this user's running tray before its binary goes away.
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_ = exec.CommandContext(ctx, "pkill", "-u", strconv.Itoa(os.Getuid()), "-x", "vorteo-node-tray").Run()
		cancel()
	}
	if err := os.Remove(autostart); err == nil {
		removed = true
	}
	// Only a link that points at this installation's tray is ours to remove.
	link := filepath.Join(home, ".local", "bin", "vorteo-node-tray")
	if target, err := os.Readlink(link); err == nil && target == liveTray {
		if os.Remove(link) == nil {
			removed = true
		}
	}
	if _, err := os.Stat(trayDir); err == nil {
		if os.RemoveAll(trayDir) == nil {
			removed = true
		}
	}
	return removed
}

func renderHeaderBanner(color, interactiveTTY, isExisting bool, existingStore *identity.Store, tsIP string, stewardDetected bool) {
	cols, rows := banner.TerminalSize()
	if interactiveTTY {
		start := time.Now()
		for i := 0; i < 6; i++ {
			fmt.Print("\x1b[2J\x1b[H")
			for _, line := range banner.ColliderFrame(time.Since(start).Seconds(), cols, rows, color, "N O D E") {
				fmt.Println(line)
			}
			time.Sleep(85 * time.Millisecond)
		}
	} else {
		lines := banner.ColliderFrame(0.8, cols, rows, color, "N O D E")
		if len(lines) > 0 {
			for _, line := range lines {
				fmt.Println(line)
			}
		} else {
			fmt.Printf("=== VORTEO NODE v%s ===\n", daemon.BuildVersion)
		}
	}
	fmt.Println()
	if isExisting {
		fmt.Printf("  %s %s -> %s\n",
			banner.Bright("In-place upgrade:", color),
			existingStore.Config().NodeID,
			banner.Green("v"+daemon.BuildVersion, color))
	} else {
		fmt.Printf("  %s %s (%s/%s)\n",
			banner.Bright("Vorteo Node:", color),
			banner.Green("v"+daemon.BuildVersion, color),
			runtime.GOOS,
			runtime.GOARCH)
	}
	if tsIP != "" {
		fmt.Printf("  %s %s\n", banner.Dim("Tailscale IPv4:", color), tsIP)
	}
	if stewardDetected {
		fmt.Printf("  %s %s\n", banner.Dim("Host governor:", color), banner.Green("Steward detected", color))
	}
	fmt.Println()
}

// shellStartStep reports how fast the account's shell opens. A slow one never fails the install.
func shellStartStep(info *protocol.ShellStartInfo) (installStep, bool) {
	if info == nil {
		return installStep{}, false
	}
	step := installStep{Label: "Check how fast your shell opens", Status: "done"}
	step.Detail = fmt.Sprintf("%s opens in %.2f seconds", info.Shell, float64(info.StartMs)/1000)
	if info.Warning != "" {
		step.Status = "warn"
		step.Detail = info.Warning
	}
	return step, true
}

func printStepLine(st installStep, color bool) {
	icon := banner.Dim("○", color)
	switch st.Status {
	case "running":
		icon = banner.Amber("◉", color)
	case "done":
		icon = banner.Green("✓", color)
	case "warn":
		icon = banner.Amber("!", color)
	case "failed":
		icon = banner.Red("✗", color)
	}
	if st.Detail != "" {
		fmt.Printf("  %s %s %s\n", icon, st.Label, banner.Dim("("+st.Detail+")", color))
	} else {
		fmt.Printf("  %s %s\n", icon, st.Label)
	}
}

func promptLine(reader *bufio.Reader, prompt, fallback string) string {
	if fallback != "" {
		fmt.Printf("%s [%s]: ", prompt, fallback)
	} else {
		fmt.Printf("%s: ", prompt)
	}
	line, err := reader.ReadString('\n')
	if err != nil {
		return fallback
	}
	trimmed := strings.TrimSpace(line)
	if trimmed == "" {
		return fallback
	}
	return trimmed
}

func currentUsername() string {
	if u := os.Getenv("USER"); u != "" {
		return u
	}
	return "current-user"
}

func detectTailscaleIPv4() string {
	out, err := exec.Command("tailscale", "ip", "-4").Output()
	if err != nil {
		return ""
	}
	lines := strings.Fields(string(out))
	if len(lines) > 0 {
		return lines[0]
	}
	return ""
}

func registerUserService(store *identity.Store) (string, bool, error) {
	binPath := store.Path("current")
	if _, err := os.Stat(binPath); err != nil {
		if exe, exeErr := os.Executable(); exeErr == nil {
			binPath = exe
		}
	}
	home, _ := os.UserHomeDir()
	tmpDir := os.Getenv("TMPDIR")
	if tmpDir == "" && home != "" {
		tmpDir = filepath.Join(home, ".tmp")
	}
	unit, err := sys.RenderServiceUnit(sys.ServiceSpec{
		BinaryPath: binPath,
		StateDir:   store.Root,
		HomeDir:    home,
		TmpDir:     tmpDir,
		SystemWide: false,
	})
	if err != nil {
		return "", false, err
	}

	switch runtime.GOOS {
	case "darwin":
		plist := filepath.Join(home, "Library", "LaunchAgents", "com.terranlabs.vorteo.node.plist")
		if err := os.MkdirAll(filepath.Dir(plist), 0755); err != nil {
			return "", false, err
		}
		if err := os.WriteFile(plist, []byte(unit), 0644); err != nil {
			return "", false, err
		}
		guiDomain := fmt.Sprintf("gui/%d", os.Getuid())
		serviceTarget := guiDomain + "/com.terranlabs.vorteo.node"
		if exec.Command("launchctl", "print", guiDomain).Run() == nil {
			_ = exec.Command("launchctl", "bootout", serviceTarget).Run()
			for i := 0; i < 10; i++ {
				if exec.Command("launchctl", "print", serviceTarget).Run() != nil {
					break
				}
				time.Sleep(200 * time.Millisecond)
			}
			if out, err := exec.Command("launchctl", "bootstrap", guiDomain, plist).CombinedOutput(); err != nil {
				return "", false, fmt.Errorf("launchctl bootstrap failed: %w (%s)", err, strings.TrimSpace(string(out)))
			}
			return "LaunchAgent active (" + plist + ")", true, nil
		}
		return "wrote " + plist + " (no GUI session; for headless boot, install LaunchDaemon via `vorteo-node service --system`)", false, nil
	case "linux":
		if _, err := exec.LookPath("systemctl"); err != nil {
			return "systemctl not found; run `vorteo-node serve` under your supervisor", false, nil
		}
		unitPath := filepath.Join(home, ".config", "systemd", "user", "vorteo-node.service")
		if err := os.MkdirAll(filepath.Dir(unitPath), 0755); err != nil {
			return "", false, err
		}
		if err := os.WriteFile(unitPath, []byte(unit), 0644); err != nil {
			return "", false, err
		}
		_ = exec.Command("systemctl", "--user", "daemon-reload").Run()
		if out, err := exec.Command("systemctl", "--user", "enable", "vorteo-node.service").CombinedOutput(); err != nil {
			return "", false, fmt.Errorf("systemctl enable failed: %w (%s)", err, strings.TrimSpace(string(out)))
		}
		if out, err := exec.Command("systemctl", "--user", "restart", "vorteo-node.service").CombinedOutput(); err != nil {
			return "", false, fmt.Errorf("systemctl restart failed: %w (%s)", err, strings.TrimSpace(string(out)))
		}
		return "systemd user service active (" + unitPath + ")", true, nil
	default:
		return "manual service startup required on " + runtime.GOOS, false, nil
	}
}

func pathExists(p string) bool {
	_, err := os.Lstat(p)
	return err == nil
}
