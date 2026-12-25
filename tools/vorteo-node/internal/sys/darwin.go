//go:build darwin

package sys

import (
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"text/template"
	"time"

	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/protocol"
)

// CollectTelemetry reads macOS CPU count, load average, memory, GPU, and disk free space.
func CollectTelemetry(diskPath string) protocol.TelemetrySnapshot {
	snap := protocol.TelemetrySnapshot{
		CPUCores: runtime.NumCPU(),
		Pressure: protocol.PressureGreen,
	}
	if out, err := exec.Command("/usr/sbin/sysctl", "-n", "hw.memsize").Output(); err == nil {
		if b, err := strconv.ParseInt(strings.TrimSpace(string(out)), 10, 64); err == nil {
			snap.TotalMemoryMiB = b / (1024 * 1024)
		}
	}
	snap.FreeMemoryMiB = macOSFreeMemMiB(snap.TotalMemoryMiB)
	if out, err := exec.Command("/usr/sbin/sysctl", "-n", "vm.loadavg").Output(); err == nil {
		// Format: "{ 1.23 1.45 1.67 }"
		fields := strings.Fields(strings.Trim(strings.TrimSpace(string(out)), "{}"))
		if len(fields) >= 2 {
			snap.Load1, _ = strconv.ParseFloat(fields[0], 64)
			snap.Load5, _ = strconv.ParseFloat(fields[1], 64)
		}
	}
	if out, err := exec.Command("/usr/sbin/sysctl", "-n", "machdep.cpu.brand_string").Output(); err == nil {
		brand := strings.TrimSpace(string(out))
		if brand != "" {
			snap.GPUDescription = brand + " (Unified Metal)"
		}
	}
	if free, err := FreeDiskBytes(diskPath); err == nil {
		snap.DiskFreeBytes = free
	}
	if total, err := TotalDiskBytes(diskPath); err == nil {
		snap.DiskTotalBytes = total
	}
	snap.VMPressure = VMPressure()
	return snap
}

// VMPressure reads native macOS XNU kern.memorystatus_vm_pressure_level.
// Level 1 = normal (green), 2 = warn (degraded), 4 = critical.
func VMPressure() protocol.PressureLevel {
	out, err := exec.Command("/usr/sbin/sysctl", "-n", "kern.memorystatus_vm_pressure_level").Output()
	if err != nil {
		return protocol.PressureGreen
	}
	level, err := strconv.Atoi(strings.TrimSpace(string(out)))
	if err != nil {
		return protocol.PressureGreen
	}
	switch {
	case level >= 4:
		return protocol.PressureCritical
	case level >= 2:
		return protocol.PressureDegraded
	default:
		return protocol.PressureGreen
	}
}

var darwinBattPercentRe = regexp.MustCompile(`(\d{1,3})%`)

// CollectPowerStatus inspects macOS power source and battery charge via pmset -g batt.
func CollectPowerStatus() PowerStatus {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/usr/bin/pmset", "-g", "batt").Output()
	if err != nil {
		// A slow or failed pmset must not read as "on AC": report unknown so the scheduler
		// keeps its last known power state instead of releasing a battery pause.
		return PowerStatus{BatteryPercent: -1, Unknown: true}
	}
	return ParseDarwinPMSetBatt(string(out))
}

// ParseDarwinPMSetBatt parses the text output of `pmset -g batt`.
func ParseDarwinPMSetBatt(raw string) PowerStatus {
	ps := PowerStatus{BatteryPercent: -1}
	// The source line is authoritative even when a charge limiter stops charging.
	header, _, _ := strings.Cut(raw, "\n")
	switch strings.TrimSpace(header) {
	case "Now drawing from 'AC Power'":
		ps.ACOnline = true
	case "Now drawing from 'Battery Power'":
		ps.OnBattery = true
	default:
		ps.Unknown = true
	}
	for _, line := range strings.Split(raw, "\n") {
		if strings.Contains(line, "InternalBattery") {
			ps.HasBattery = true
			for _, part := range strings.Split(line, ";") {
				state, _, _ := strings.Cut(strings.TrimSpace(part), " present:")
				switch state {
				case "not charging":
					ps.ChargeState = "not_charging"
				case "charging", "charged", "discharging":
					ps.ChargeState = state
				}
			}
			if m := darwinBattPercentRe.FindStringSubmatch(line); len(m) == 2 {
				if pct, err := strconv.Atoi(m[1]); err == nil && pct >= 0 && pct <= 100 {
					ps.BatteryPercent = pct
				}
			}
			break
		}
	}
	return ps
}

func macOSFreeMemMiB(totalMiB int64) int64 {
	out, err := exec.Command("/usr/bin/vm_stat").Output()
	if err != nil {
		return totalMiB / 2
	}
	pageSize := int64(16384)
	var freePages, inactivePages, speculativePages, purgeablePages int64
	for _, line := range strings.Split(string(out), "\n") {
		if strings.Contains(line, "page size of ") {
			parts := strings.Split(line, "page size of ")
			if len(parts) == 2 {
				nStr := strings.Fields(parts[1])[0]
				if n, err := strconv.ParseInt(nStr, 10, 64); err == nil && n > 0 {
					pageSize = n
				}
			}
			continue
		}
		parse := func(prefix string) (int64, bool) {
			if !strings.HasPrefix(line, prefix) {
				return 0, false
			}
			val := strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(line, prefix), "."))
			n, err := strconv.ParseInt(val, 10, 64)
			return n, err == nil
		}
		if n, ok := parse("Pages free:"); ok {
			freePages = n
		} else if n, ok := parse("Pages inactive:"); ok {
			inactivePages = n
		} else if n, ok := parse("Pages speculative:"); ok {
			speculativePages = n
		} else if n, ok := parse("Pages purgeable:"); ok {
			purgeablePages = n
		}
	}
	avail := (freePages + inactivePages + speculativePages + purgeablePages) * pageSize / (1024 * 1024)
	if avail <= 0 && totalMiB > 0 {
		return totalMiB / 2
	}
	return avail
}

// FreeDiskBytes returns available bytes for non-root users on the filesystem hosting path.
func FreeDiskBytes(path string) (int64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, err
	}
	return int64(st.Bavail) * int64(st.Bsize), nil
}

// TotalDiskBytes returns the size of the filesystem hosting path.
func TotalDiskBytes(path string) (int64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, err
	}
	return int64(st.Blocks) * int64(st.Bsize), nil
}

// ConfigureCommand sets process-group isolation for child execution.
func ConfigureCommand(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

// ApplyPriority adjusts POSIX nice level for a process group.
func ApplyPriority(pgid int, nice int) error {
	if pgid <= 0 {
		return nil
	}
	return syscall.Setpriority(syscall.PRIO_PGRP, pgid, nice)
}

// ApplyEfficiencyMode moves a process group to background/E-cores via macOS taskpolicy.
func ApplyEfficiencyMode(pgid int, background bool) error {
	if pgid <= 0 {
		return nil
	}
	pids := listGroupPIDs(pgid)
	flag := "-B"
	if background {
		flag = "-b"
	}
	var lastErr error
	for _, pid := range pids {
		if err := exec.Command("/usr/sbin/taskpolicy", flag, "-p", strconv.Itoa(pid)).Run(); err != nil {
			lastErr = err
		}
	}
	return lastErr
}

// SignalProcessGroup sends sig to every process in the job's process group.
func SignalProcessGroup(pgid int, sig syscall.Signal) error {
	if pgid <= 0 {
		return nil
	}
	return syscall.Kill(-pgid, sig)
}

func listGroupPIDs(pgid int) []int {
	out, err := exec.Command("/bin/ps", "-eo", "pid=,pgid=").Output()
	if err != nil {
		return []int{pgid}
	}
	var pids []int
	target := strconv.Itoa(pgid)
	for _, line := range strings.Split(string(out), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 && fields[1] == target {
			if p, err := strconv.Atoi(fields[0]); err == nil && p > 0 {
				pids = append(pids, p)
			}
		}
	}
	if len(pids) == 0 {
		return []int{pgid}
	}
	return pids
}

var safeUserRE = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]*$`)

// RenderServiceUnit generates a macOS launchd plist (LaunchAgent or system LaunchDaemon).
func RenderServiceUnit(spec ServiceSpec) (string, error) {
	if spec.BinaryPath == "" || spec.StateDir == "" {
		return "", errors.New("binary path and state dir are required")
	}
	if spec.User != "" && !safeUserRE.MatchString(spec.User) {
		return "", fmt.Errorf("invalid username %q", spec.User)
	}
	esc := func(s string) (string, error) {
		var b strings.Builder
		if err := xml.EscapeText(&b, []byte(s)); err != nil {
			return "", err
		}
		return b.String(), nil
	}
	binEsc, err := esc(spec.BinaryPath)
	if err != nil {
		return "", err
	}
	dirEsc, err := esc(spec.StateDir)
	if err != nil {
		return "", err
	}
	logEsc, err := esc(spec.StateDir + "/daemon.log")
	if err != nil {
		return "", err
	}
	userEsc, err := esc(spec.User)
	if err != nil {
		return "", err
	}
	groupEsc, err := esc(spec.Group)
	if err != nil {
		return "", err
	}
	homeEsc, err := esc(spec.HomeDir)
	if err != nil {
		return "", err
	}
	tmpEsc, err := esc(spec.TmpDir)
	if err != nil {
		return "", err
	}
	// A service registered under another label (VORTEO_NODE_SERVICE_LABEL) gets that label in its
	// unit, and is told its own label, so the daemon it runs restarts and updates that service
	// and not the default one.
	customLabel := validatedCustomServiceLabel()
	hasEnv := userEsc != "" || homeEsc != "" || tmpEsc != "" || customLabel != ""
	const tmpl = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{{.Label}}</string>
{{- if .User }}
  <key>UserName</key><string>{{.User}}</string>
{{- end }}
{{- if .Group }}
  <key>GroupName</key><string>{{.Group}}</string>
{{- end }}
{{- if .HasEnv }}
  <key>EnvironmentVariables</key>
  <dict>
{{- if .User }}
    <key>USER</key><string>{{.User}}</string>
{{- end }}
{{- if .Home }}
    <key>HOME</key><string>{{.Home}}</string>
{{- end }}
{{- if .Tmp }}
    <key>TMPDIR</key><string>{{.Tmp}}</string>
{{- end }}
{{- if .CustomLabel }}
    <key>VORTEO_NODE_SERVICE_LABEL</key><string>{{.CustomLabel}}</string>
{{- end }}
  </dict>
{{- end }}
  <key>ProgramArguments</key>
  <array>
    <string>{{.Bin}}</string>
    <string>serve</string>
    <string>--state</string>
    <string>{{.Dir}}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>{{.Log}}</string>
  <key>StandardErrorPath</key><string>{{.Log}}</string>
</dict>
</plist>
`
	t, err := template.New("launchd").Parse(tmpl)
	if err != nil {
		return "", err
	}
	var out bytes.Buffer
	if err := t.Execute(&out, struct {
		User, Group, Home, Tmp, Bin, Dir, Log string
		Label, CustomLabel                    string
		HasEnv                                bool
	}{userEsc, groupEsc, homeEsc, tmpEsc, binEsc, dirEsc, logEsc, xmlEscape(launchdLabel()), xmlEscape(customLabel), hasEnv}); err != nil {
		return "", err
	}
	return out.String(), nil
}

func xmlEscape(s string) string {
	var b bytes.Buffer
	_ = xml.EscapeText(&b, []byte(s))
	return b.String()
}

const (
	launchctlCommandTimeout = 15 * time.Second
	maxConfirmLogBytes      = 256 << 10 // 256 KiB cap on update-confirm.log
)

var validServiceLabelRE = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
var plistFirstArgRE = regexp.MustCompile(`(?s)<key>ProgramArguments</key>\s*<array>\s*<string>([^<]+)</string>`)

// IsServiceRegistered reports whether a managed macOS launchd service exists for this Worker.
func IsServiceRegistered() bool {
	return launchdTarget() != ""
}

// ServiceExecutablePath parses the registered launchd plist's first ProgramArguments entry
// so self-update validation can confirm the service launches through <stateDir>/current.
func ServiceExecutablePath() string {
	plistPath := launchdPlistPath()
	if plistPath == "" {
		return ""
	}
	b, err := os.ReadFile(plistPath)
	if err != nil {
		if !unprivilegedSystemService() {
			return ""
		}
		out, pErr := launchctlPrint(launchdTarget())
		if pErr != nil {
			return ""
		}
		if m := launchctlProgramRE.FindSubmatch(out); len(m) == 2 {
			return strings.TrimSpace(string(m[1]))
		}
		return ""
	}
	m := plistFirstArgRE.FindSubmatch(b)
	if len(m) < 2 {
		return ""
	}
	return strings.TrimSpace(string(m[1]))
}

func sanitizeAttemptToken(attemptID string) string {
	clean := strings.TrimSpace(attemptID)
	if clean == "" || !validServiceLabelRE.MatchString(clean) {
		return fmt.Sprintf("upd-%d", time.Now().UnixNano())
	}
	return clean
}

func confirmLabelFor(attemptID string) string {
	return launchdLabel() + ".update-confirm." + sanitizeAttemptToken(attemptID)
}

func confirmPlistPath(stateDir, attemptID string) string {
	return filepath.Join(stateDir, "update-confirm-"+sanitizeAttemptToken(attemptID)+".plist")
}

func rotateConfirmLogIfLarge(logPath string) {
	info, err := os.Stat(logPath)
	if err != nil || info.Size() <= maxConfirmLogBytes {
		return
	}
	_ = os.Rename(logPath, logPath+".prev")
}

// LaunchDetachedConfirm schedules the previous known-good binary as a separate per-attempt
// launchd job so it survives `launchctl kickstart -k` on the main Worker service, never collides
// with an earlier attempt in the same login session, and can verify live health or roll back.
func LaunchDetachedConfirm(prevBin, stateDir, attemptID string) error {
	safeAttempt := sanitizeAttemptToken(attemptID)
	label := confirmLabelFor(safeAttempt)
	plistPath := confirmPlistPath(stateDir, safeAttempt)
	logPath := filepath.Join(stateDir, "update-confirm.log")
	rotateConfirmLogIfLarge(logPath)

	var envEntries strings.Builder
	fmt.Fprintf(&envEntries, "    <key>VORTEO_NODE_CONFIRM_LABEL</key><string>%s</string>\n", xmlEscape(label))
	if custom := validatedCustomServiceLabel(); custom != "" {
		fmt.Fprintf(&envEntries, "    <key>VORTEO_NODE_SERVICE_LABEL</key><string>%s</string>\n", xmlEscape(custom))
	}
	// The helper finds the service's plist under its home directory. It must look where the
	// daemon looks: a service whose unit sets its own HOME would otherwise not be found by a
	// helper that launchd starts with the account's home.
	if home := os.Getenv("HOME"); home != "" {
		fmt.Fprintf(&envEntries, "    <key>HOME</key><string>%s</string>\n", xmlEscape(home))
	}
	envBlock := fmt.Sprintf("  <key>EnvironmentVariables</key>\n  <dict>\n%s  </dict>\n", envEntries.String())

	plist := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>%s</string>
%s  <key>ProgramArguments</key>
  <array>
    <string>%s</string>
    <string>update</string>
    <string>confirm</string>
    <string>--state</string>
    <string>%s</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><false/>
%s  <key>StandardOutPath</key><string>%s</string>
  <key>StandardErrorPath</key><string>%s</string>
</dict>
</plist>
`, xmlEscape(label), envBlock, xmlEscape(prevBin), xmlEscape(stateDir), confirmSessionTypes(), xmlEscape(logPath), xmlEscape(logPath))
	if err := os.WriteFile(plistPath, []byte(plist), 0600); err != nil {
		return fmt.Errorf("write confirm plist: %w", err)
	}
	domain := confirmDomain()
	ctx, cancel := context.WithTimeout(context.Background(), launchctlCommandTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/bin/launchctl", "bootstrap", domain, plistPath)
	cmd.WaitDelay = 3 * time.Second
	out, err := cmd.CombinedOutput()
	if err != nil {
		_ = os.Remove(plistPath)
		return fmt.Errorf("launchctl bootstrap confirm helper: %w (%s)", err, strings.TrimSpace(string(out)))
	}
	return nil
}

// SweepConfirmPlists removes leftover update-confirm-*.plist files on daemon boot (N5/SF3),
// skipping skipAttemptID (if non-empty) so an active helper's plist is never removed.
func SweepConfirmPlists(stateDir, skipAttemptID string) {
	_ = os.Remove(filepath.Join(stateDir, "update-confirm.plist"))
	skipPath := ""
	if skipAttemptID != "" {
		skipPath = confirmPlistPath(stateDir, skipAttemptID)
	}
	matches, err := filepath.Glob(filepath.Join(stateDir, "update-confirm-*.plist"))
	if err != nil {
		return
	}
	for _, m := range matches {
		if skipPath != "" && filepath.Clean(m) == filepath.Clean(skipPath) {
			continue
		}
		_ = os.Remove(m)
	}
}

// CleanupDetachedConfirm removes the transient confirm plist file and unloads its per-attempt
// launchd job cleanly so jobs never linger in the login session or race with subsequent updates.
func CleanupDetachedConfirm(stateDir, attemptID string) {
	_ = os.Remove(filepath.Join(stateDir, "update-confirm.plist"))
	if attemptID != "" {
		_ = os.Remove(confirmPlistPath(stateDir, attemptID))
	}
	label := strings.TrimSpace(os.Getenv("VORTEO_NODE_CONFIRM_LABEL"))
	if label == "" && attemptID != "" {
		label = confirmLabelFor(attemptID)
	}
	if label == "" || !validServiceLabelRE.MatchString(label) {
		return
	}
	if attemptID == "" {
		if idx := strings.LastIndex(label, ".update-confirm."); idx >= 0 {
			suffix := label[idx+len(".update-confirm."):]
			if validServiceLabelRE.MatchString(suffix) {
				_ = os.Remove(filepath.Join(stateDir, "update-confirm-"+suffix+".plist"))
			}
		}
	}
	target := confirmDomain() + "/" + label
	// Boot out asynchronously after a brief pause so when called from inside the confirm job
	// itself, RunDetachedUpdateConfirm finishes returning cleanly before launchd unloads the job.
	cmd := exec.Command("/bin/sh", "-c", `sleep 1; /bin/launchctl bootout "$1" >/dev/null 2>&1 || true`, "vorteo-confirm-cleanup", target)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err == nil {
		_ = cmd.Process.Release()
	}
}

// RestartRegisteredService restarts the registered macOS launchd service if installed.
// Returns restarted=false when no launchd service is registered (standalone CLI install).
func RestartRegisteredService() (restarted bool, err error) {
	target := launchdTarget()
	if target == "" {
		return false, nil
	}
	if unprivilegedSystemService() {
		return true, restartByExit(target)
	}
	ctx, cancel := context.WithTimeout(context.Background(), launchctlCommandTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/bin/launchctl", "kickstart", "-k", target)
	cmd.WaitDelay = 3 * time.Second
	out, err := cmd.CombinedOutput()
	if err != nil {
		return true, fmt.Errorf("launchctl kickstart %s: %w (%s)", target, err, strings.TrimSpace(string(out)))
	}
	return true, nil
}

// CheckRegisteredServiceRunning verifies the launchd service is loaded and running.
func CheckRegisteredServiceRunning(ctx context.Context) error {
	target := launchdTarget()
	if target == "" {
		return nil
	}
	out, err := exec.CommandContext(ctx, "/bin/launchctl", "print", target).CombinedOutput()
	if err != nil {
		return fmt.Errorf("launchctl print %s: %w (%s)", target, err, strings.TrimSpace(string(out)))
	}
	text := string(out)
	if !strings.Contains(text, "state = running") {
		return fmt.Errorf("launchd service %s is not running", target)
	}
	return nil
}

func validatedCustomServiceLabel() string {
	custom := strings.TrimSpace(os.Getenv("VORTEO_NODE_SERVICE_LABEL"))
	if custom != "" && validServiceLabelRE.MatchString(custom) {
		return custom
	}
	return ""
}

func launchdLabel() string {
	if custom := validatedCustomServiceLabel(); custom != "" {
		return custom
	}
	return "com.terranlabs.vorteo.node"
}

func launchdDomain() string {
	plist := launchdPlistPath()
	if isSystemPlist(plist) {
		return "system"
	}
	if plist != "" {
		return fmt.Sprintf("gui/%d", os.Getuid())
	}
	if effectiveUID() == 0 {
		return "system"
	}
	return fmt.Sprintf("gui/%d", os.Getuid())
}

// Overridable in tests.
var (
	launchDaemonsDir = "/Library/LaunchDaemons"
	effectiveUID     = os.Geteuid
	currentUsername  = func() string {
		u, err := user.Current()
		if err != nil {
			return ""
		}
		return u.Username
	}
)

func systemPlistPath() string {
	return filepath.Join(launchDaemonsDir, launchdLabel()+".plist")
}

func isSystemPlist(plist string) bool {
	return plist != "" && filepath.Dir(plist) == filepath.Clean(launchDaemonsDir)
}

// launchdPlistPath finds the unit that runs this Node. Root looks in the system directory first.
// An ordinary user has its own LaunchAgent, or a system service that an administrator installed
// to run the Node as that user. An installer can leave both files behind, so when both exist the
// one launchd has loaded counts.
func launchdPlistPath() string {
	sysPath := systemPlistPath()
	_, sysErr := os.Stat(sysPath)
	if effectiveUID() == 0 && sysErr == nil {
		return sysPath
	}
	userPath := ""
	if home, _ := os.UserHomeDir(); home != "" {
		candidate := filepath.Join(home, "Library", "LaunchAgents", launchdLabel()+".plist")
		if _, err := os.Stat(candidate); err == nil {
			userPath = candidate
		}
	}
	if effectiveUID() == 0 || sysErr != nil || !systemUnitRunsAsCurrentUser(sysPath) {
		return userPath
	}
	if userPath != "" {
		_, agentErr := launchctlPrint(fmt.Sprintf("gui/%d/%s", os.Getuid(), launchdLabel()))
		if agentErr == nil {
			return userPath
		}
		if _, err := launchctlPrint("system/" + launchdLabel()); err != nil {
			return userPath
		}
	}
	return sysPath
}

// systemUnitRunsAsCurrentUser tells this user's own Node from one that root or another account
// runs under the same label on a shared Mac. Without a clear answer the unit is not ours.
func systemUnitRunsAsCurrentUser(sysPath string) bool {
	name := currentUsername()
	if name == "" {
		return false
	}
	var m [][]byte
	if b, err := os.ReadFile(sysPath); err == nil {
		m = plistUserNameRE.FindSubmatch(b)
	} else if out, err := launchctlPrint("system/" + launchdLabel()); err == nil {
		m = launchctlUserNameRE.FindSubmatch(out)
	}
	return len(m) == 2 && string(m[1]) == name
}

// launchctlPrint asks launchd to describe a service. Any user may ask about a system service,
// which matters when its unit is readable only by root. Overridable in tests.
var launchctlPrint = func(target string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), launchctlCommandTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/bin/launchctl", "print", target)
	cmd.WaitDelay = 3 * time.Second
	out, err := cmd.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("launchctl print %s: %w (%s)", target, err, strings.TrimSpace(string(out)))
	}
	return out, nil
}

var (
	launchctlProgramRE    = regexp.MustCompile(`(?m)^\s*program = (\S.*?)\s*$`)
	launchctlUserNameRE   = regexp.MustCompile(`(?m)^\s*username = (\S+)\s*$`)
	plistUserNameRE       = regexp.MustCompile(`<key>UserName</key>\s*<string>\s*([^<]*?)\s*</string>`)
	launchctlPropertiesRE = regexp.MustCompile(`(?m)^\s*properties = (.*)$`)
)

// unprivilegedSystemService reports a system service that runs this Node as an ordinary user.
// That user may not ask launchd to restart or change the service, so the Node restarts by
// exiting and relies on the unit's KeepAlive, and its update helper runs in the user's own
// background domain.
func unprivilegedSystemService() bool {
	return effectiveUID() != 0 && isSystemPlist(launchdPlistPath())
}

var launchctlPidRE = regexp.MustCompile(`(?m)^\s*pid = (\d+)\s*$`)

// ServiceRestartPrecheck refuses a self-update that could leave the Node stopped: a system
// service running as an ordinary user comes back only if launchd restarts it by itself. Only
// launchd's own answer counts, because a unit edited on disk has no effect until it is reloaded.
func ServiceRestartPrecheck() error {
	if !unprivilegedSystemService() {
		return nil
	}
	out, err := launchctlPrint(launchdTarget())
	if err != nil {
		return fmt.Errorf("cannot self-update: launchd would not describe this system service: %w", err)
	}
	m := launchctlPropertiesRE.FindSubmatch(out)
	if len(m) < 2 || !strings.Contains(strings.ToLower(string(m[1])), "keepalive") {
		return errors.New("cannot self-update: launchd is not set to restart this system service by itself (KeepAlive), so it would stay stopped after an update; add KeepAlive to its unit and reload the service")
	}
	return nil
}

// confirmDomain is where the per-attempt update helper is registered.
func confirmDomain() string {
	if unprivilegedSystemService() {
		return fmt.Sprintf("user/%d", os.Getuid())
	}
	return launchdDomain()
}

// confirmSessionTypes lets the helper load without a desktop session. launchd refuses an agent
// in the per-user domain ("Bootstrap failed: 5") unless it says it may run in the background.
func confirmSessionTypes() string {
	if !unprivilegedSystemService() {
		return ""
	}
	return "  <key>LimitLoadToSessionType</key><string>Background</string>\n"
}

// restartByExit stops the running service process, which belongs to this user, and lets
// launchd's KeepAlive start it again through <stateDir>/current.
func restartByExit(target string) error {
	if err := ServiceRestartPrecheck(); err != nil {
		return err
	}
	out, err := launchctlPrint(target)
	if err != nil {
		return err
	}
	m := launchctlPidRE.FindSubmatch(out)
	if len(m) < 2 {
		// Not running: launchd starts it by itself under KeepAlive.
		return nil
	}
	pid, err := strconv.Atoi(string(m[1]))
	if err != nil || pid <= 1 || pid == os.Getpid() {
		return fmt.Errorf("launchd reported an unusable pid %q for %s", m[1], target)
	}
	if err := syscall.Kill(pid, syscall.SIGTERM); err != nil && !errors.Is(err, syscall.ESRCH) {
		return fmt.Errorf("stop service process %d: %w", pid, err)
	}
	// A draining Node exits promptly; one that does not is stopped so the new version can start.
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if err := syscall.Kill(pid, 0); errors.Is(err, syscall.ESRCH) {
			return nil
		}
		time.Sleep(200 * time.Millisecond)
	}
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
		return fmt.Errorf("force stop service process %d: %w", pid, err)
	}
	return nil
}

func launchdTarget() string {
	plist := launchdPlistPath()
	if plist == "" {
		return ""
	}
	label := launchdLabel()
	if isSystemPlist(plist) {
		return "system/" + label
	}
	return fmt.Sprintf("gui/%d/%s", os.Getuid(), label)
}
