//go:build linux

package sys

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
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

// CollectTelemetry reads Linux CPU count, loadavg, /proc/meminfo, and disk free space.
func CollectTelemetry(diskPath string) protocol.TelemetrySnapshot {
	snap := protocol.TelemetrySnapshot{
		CPUCores: runtime.NumCPU(),
		Pressure: protocol.PressureGreen,
	}
	if b, err := os.ReadFile("/proc/meminfo"); err == nil {
		for _, line := range strings.Split(string(b), "\n") {
			fields := strings.Fields(line)
			if len(fields) < 2 {
				continue
			}
			valKiB, err := strconv.ParseInt(fields[1], 10, 64)
			if err != nil {
				continue
			}
			switch fields[0] {
			case "MemTotal:":
				snap.TotalMemoryMiB = valKiB / 1024
			case "MemAvailable:":
				snap.FreeMemoryMiB = valKiB / 1024
			}
		}
	}
	if b, err := os.ReadFile("/proc/loadavg"); err == nil {
		fields := strings.Fields(string(b))
		if len(fields) >= 2 {
			snap.Load1, _ = strconv.ParseFloat(fields[0], 64)
			snap.Load5, _ = strconv.ParseFloat(fields[1], 64)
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

// VMPressure reads Linux PSI /proc/pressure/memory when available.
func VMPressure() protocol.PressureLevel {
	raw, err := os.ReadFile("/proc/pressure/memory")
	if err != nil {
		return protocol.PressureGreen
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if !strings.HasPrefix(line, "some ") {
			continue
		}
		for _, field := range strings.Fields(line) {
			if strings.HasPrefix(field, "avg10=") {
				v, err := strconv.ParseFloat(strings.TrimPrefix(field, "avg10="), 64)
				if err == nil {
					switch {
					case v >= 50.0:
						return protocol.PressureCritical
					case v >= 15.0:
						return protocol.PressureDegraded
					}
				}
			}
		}
	}
	return protocol.PressureGreen
}

// FreeDiskBytes returns available bytes on the filesystem hosting path.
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

// CollectPowerStatus inspects Linux /sys/class/power_supply for battery state.
func CollectPowerStatus() PowerStatus {
	ps := PowerStatus{BatteryPercent: -1}
	entries, err := os.ReadDir("/sys/class/power_supply")
	if err != nil {
		return ps
	}
	for _, ent := range entries {
		base := filepath.Join("/sys/class/power_supply", ent.Name())
		typ, err := os.ReadFile(filepath.Join(base, "type"))
		if err != nil {
			continue
		}
		supply := strings.TrimSpace(string(typ))
		if strings.EqualFold(supply, "Mains") {
			online, err := os.ReadFile(filepath.Join(base, "online"))
			if err == nil && strings.TrimSpace(string(online)) == "1" {
				ps.ACOnline = true
			}
			continue
		}
		// Keep the first battery for job policy, but look for mains in any order.
		if ps.HasBattery || !strings.EqualFold(supply, "Battery") {
			continue
		}
		ps.HasBattery = true
		if st, err := os.ReadFile(filepath.Join(base, "status")); err == nil {
			if strings.EqualFold(strings.TrimSpace(string(st)), "Discharging") {
				ps.OnBattery = true
			}
		}
		if capRaw, err := os.ReadFile(filepath.Join(base, "capacity")); err == nil {
			if pct, err := strconv.Atoi(strings.TrimSpace(string(capRaw))); err == nil && pct >= 0 && pct <= 100 {
				ps.BatteryPercent = pct
			}
		}
	}
	return ps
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

// ApplyEfficiencyMode lowers priority on Linux (nice 19 when background, 5 otherwise).
func ApplyEfficiencyMode(pgid int, background bool) error {
	if background {
		return ApplyPriority(pgid, 19)
	}
	return ApplyPriority(pgid, 5)
}

// SignalProcessGroup sends sig to every process in the job's process group.
func SignalProcessGroup(pgid int, sig syscall.Signal) error {
	if pgid <= 0 {
		return nil
	}
	return syscall.Kill(-pgid, sig)
}

// MeasureProcessGroup sums RSS bytes and CPU seconds across all processes in pgid via /proc.
func MeasureProcessGroup(pgid int) ProcessTreeUsage {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return ProcessTreeUsage{}
	}
	pageSize := int64(os.Getpagesize())
	const clkTck = 100.0
	var usage ProcessTreeUsage
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid <= 0 {
			continue
		}
		statBytes, err := os.ReadFile(filepath.Join("/proc", entry.Name(), "stat"))
		if err != nil {
			continue
		}
		// Strip comm in parentheses safely (may contain spaces).
		idx := bytes.LastIndexByte(statBytes, ')')
		if idx < 0 || idx+2 >= len(statBytes) {
			continue
		}
		fields := strings.Fields(string(statBytes[idx+2:]))
		// fields[0]=state, [1]=ppid, [2]=pgrp, [11]=utime, [12]=stime, [21]=rss
		if len(fields) < 22 {
			continue
		}
		pgrp, err := strconv.Atoi(fields[2])
		if err != nil || pgrp != pgid {
			continue
		}
		utime, _ := strconv.ParseFloat(fields[11], 64)
		stime, _ := strconv.ParseFloat(fields[12], 64)
		rssPages, _ := strconv.ParseInt(fields[21], 10, 64)
		usage.RSSBytes += rssPages * pageSize
		usage.CPUTimeSec += (utime + stime) / clkTck
		usage.ProcCount++
	}
	return usage
}

// RenderServiceUnit generates a systemd unit file (user or system-wide).
func RenderServiceUnit(spec ServiceSpec) (string, error) {
	if spec.BinaryPath == "" || spec.StateDir == "" {
		return "", errors.New("binary path and state dir are required")
	}
	const tmpl = `[Unit]
Description=Vorteo Execution Node Daemon
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
Type=simple
{{- if and .SystemWide .User }}
User={{.User}}
{{- end }}
{{- if and .SystemWide .Group }}
Group={{.Group}}
{{- end }}
{{- if .Home }}
Environment=HOME={{.Home}}
{{- end }}
{{- if .Tmp }}
Environment=TMPDIR={{.Tmp}}
{{- end }}
ExecStart={{.Bin}} serve --state {{.Dir}}
Restart=always
RestartSec=5
UMask=0077

[Install]
WantedBy={{if .SystemWide}}multi-user.target{{else}}default.target{{end}}
`
	t, err := template.New("systemd").Parse(tmpl)
	if err != nil {
		return "", err
	}
	var out bytes.Buffer
	if err := t.Execute(&out, struct {
		SystemWide bool
		User       string
		Group      string
		Home       string
		Tmp        string
		Bin        string
		Dir        string
	}{spec.SystemWide, spec.User, spec.Group, spec.HomeDir, spec.TmpDir, spec.BinaryPath, spec.StateDir}); err != nil {
		return "", err
	}
	return out.String(), nil
}

const systemctlCommandTimeout = 120 * time.Second

var validSystemdUnitRE = regexp.MustCompile(`^[A-Za-z0-9._@-]+$`)

func systemdUnitName() (string, error) {
	custom := strings.TrimSpace(os.Getenv("VORTEO_NODE_SERVICE_LABEL"))
	if custom == "" {
		return "vorteo-node.service", nil
	}
	if !validSystemdUnitRE.MatchString(custom) {
		return "", fmt.Errorf("invalid VORTEO_NODE_SERVICE_LABEL %q", custom)
	}
	if strings.HasSuffix(custom, ".service") {
		return custom, nil
	}
	return custom + ".service", nil
}

func systemdUnitPath() string {
	unitName, err := systemdUnitName()
	if err != nil {
		return ""
	}
	if os.Geteuid() == 0 {
		sysUnit := "/etc/systemd/system/" + unitName
		if _, err := os.Stat(sysUnit); err == nil {
			return sysUnit
		}
	}
	home, _ := os.UserHomeDir()
	if home != "" {
		userUnit := filepath.Join(home, ".config", "systemd", "user", unitName)
		if _, err := os.Stat(userUnit); err == nil {
			return userUnit
		}
	}
	return ""
}

// ServiceExecutablePath parses the registered systemd unit's ExecStart executable path.
func ServiceExecutablePath() string {
	unitPath := systemdUnitPath()
	if unitPath == "" {
		return ""
	}
	b, err := os.ReadFile(unitPath)
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(b), "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "ExecStart=") {
			fields := strings.Fields(strings.TrimPrefix(trimmed, "ExecStart="))
			if len(fields) > 0 {
				return fields[0]
			}
		}
	}
	return ""
}

// IsServiceRegistered reports whether a managed Linux systemd unit exists for this Worker.
func IsServiceRegistered() bool {
	if _, err := exec.LookPath("systemctl"); err != nil {
		return false
	}
	return systemdUnitPath() != ""
}

// ServiceRestartPrecheck has nothing to refuse on Linux: remote self-update is not offered there.
func ServiceRestartPrecheck() error { return nil }

// LaunchDetachedConfirm is intentionally disabled on Linux until verified on a real systemd host (N6).
func LaunchDetachedConfirm(_, _, _ string) error {
	return errors.New("host-initiated remote self-updates are not yet supported on linux; run 'vorteo-worker update' locally")
}

// CleanupDetachedConfirm is a no-op on Linux.
func CleanupDetachedConfirm(_, _ string) {}

// SweepConfirmPlists is a no-op on Linux.
func SweepConfirmPlists(_, _ string) {}

// RestartRegisteredService restarts the registered Linux systemd unit if installed.
func RestartRegisteredService() (restarted bool, err error) {
	bin, err := exec.LookPath("systemctl")
	if err != nil {
		return false, nil
	}
	unitName, err := systemdUnitName()
	if err != nil {
		return false, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), systemctlCommandTimeout)
	defer cancel()
	if os.Geteuid() == 0 {
		if _, err := os.Stat("/etc/systemd/system/" + unitName); err == nil {
			cmd := exec.CommandContext(ctx, bin, "restart", unitName)
			cmd.WaitDelay = 3 * time.Second
			out, err := cmd.CombinedOutput()
			if err != nil {
				return true, fmt.Errorf("systemctl restart %s: %w (%s)", unitName, err, strings.TrimSpace(string(out)))
			}
			return true, nil
		}
	}
	home, _ := os.UserHomeDir()
	if home != "" {
		unit := filepath.Join(home, ".config", "systemd", "user", unitName)
		if _, err := os.Stat(unit); err == nil {
			cmd := exec.CommandContext(ctx, bin, "--user", "restart", unitName)
			cmd.WaitDelay = 3 * time.Second
			out, err := cmd.CombinedOutput()
			if err != nil {
				return true, fmt.Errorf("systemctl --user restart %s: %w (%s)", unitName, err, strings.TrimSpace(string(out)))
			}
			return true, nil
		}
	}
	return false, nil
}

// CheckRegisteredServiceRunning verifies the systemd service is active.
func CheckRegisteredServiceRunning(ctx context.Context) error {
	bin, err := exec.LookPath("systemctl")
	if err != nil {
		return nil
	}
	unitName, err := systemdUnitName()
	if err != nil {
		return err
	}
	if os.Geteuid() == 0 {
		if _, err := os.Stat("/etc/systemd/system/" + unitName); err == nil {
			out, err := exec.CommandContext(ctx, bin, "is-active", unitName).CombinedOutput()
			if err != nil || strings.TrimSpace(string(out)) != "active" {
				return fmt.Errorf("systemd %s is not active (%s)", unitName, strings.TrimSpace(string(out)))
			}
			return nil
		}
	}
	home, _ := os.UserHomeDir()
	if home != "" {
		unit := filepath.Join(home, ".config", "systemd", "user", unitName)
		if _, err := os.Stat(unit); err == nil {
			out, err := exec.CommandContext(ctx, bin, "--user", "is-active", unitName).CombinedOutput()
			if err != nil || strings.TrimSpace(string(out)) != "active" {
				return fmt.Errorf("systemd user %s is not active (%s)", unitName, strings.TrimSpace(string(out)))
			}
		}
	}
	return nil
}
