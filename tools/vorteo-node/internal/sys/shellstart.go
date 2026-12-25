package sys

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/terran-labs/vorteo/tools/vorteo-node/internal/protocol"
)

// The Host runs the same check in packages/server/src/server/nodes/shell-start.ts. Keep the limits,
// wording and offender table in step.
//
// Agent programs open the account's own shell for every command, often about once a second on a
// busy machine, so a start-up file that loads a version manager can cost whole processor cores.
// Node jobs run under /bin/sh and skip those files, but tools started by a job may not.
const (
	// shellStartSlow is the added start-up time that earns a warning.
	shellStartSlow = 500 * time.Millisecond
	// shellStartLimit bounds each measured start, so a shell that hangs cannot hold up an install.
	shellStartLimit   = 15 * time.Second
	shellStartSamples = 3
	maxShellCauses    = 3
)

// ShellStartProbe measures how long the account's shell takes to open. Empty fields use this account.
type ShellStartProbe struct {
	Shell   string
	HomeDir string
	Env     []string
	Limit   time.Duration
}

// Run times the shell with its start-up files, as agent programs open it, and without them.
// It returns nil when the shell cannot be started, because then there is nothing to compare.
func (p ShellStartProbe) Run(ctx context.Context) *protocol.ShellStartInfo {
	if p.Shell == "" {
		p.Shell = AccountShell()
	}
	if p.HomeDir == "" {
		p.HomeDir, _ = os.UserHomeDir()
	}
	if p.Limit == 0 {
		p.Limit = shellStartLimit
	}
	name := filepath.Base(p.Shell)
	start, timedOut, err := p.fastest(ctx, "-l", "-c", "exit 0")
	if err != nil {
		return nil
	}
	info := &protocol.ShellStartInfo{
		Shell:      name,
		StartMs:    start.Milliseconds(),
		TimedOut:   timedOut,
		MeasuredAt: time.Now().Unix(),
	}
	var bare time.Duration
	if args := bareShellArgs(name); args != nil {
		if d, _, err := p.fastest(ctx, append(args, "-c", "exit 0")...); err == nil {
			bare = d
			ms := bare.Milliseconds()
			info.BareMs = &ms
		}
	}
	// A busy machine slows both starts. Only the difference is the start-up files' doing.
	if !timedOut && start-bare < shellStartSlow {
		return info
	}
	info.Causes = shellStartCauses(name, p.HomeDir, p.Env)
	info.Warning = shellStartWarning(info, p.Limit)
	return info
}

// fastest returns the quickest of a few starts, which other work on the machine disturbs least.
// It stops early once a start is slow enough that repeating it would only cost time.
func (p ShellStartProbe) fastest(ctx context.Context, args ...string) (time.Duration, bool, error) {
	best := time.Duration(0)
	for i := 0; i < shellStartSamples; i++ {
		took, timedOut, err := p.once(ctx, args...)
		if err != nil || timedOut {
			return took, timedOut, err
		}
		if i == 0 || took < best {
			best = took
		}
		if took > 4*shellStartSlow {
			break
		}
	}
	return best, false, nil
}

func (p ShellStartProbe) once(ctx context.Context, args ...string) (time.Duration, bool, error) {
	ctx, cancel := context.WithTimeout(ctx, p.Limit)
	defer cancel()
	cmd := exec.CommandContext(ctx, p.Shell, args...)
	cmd.Env = p.Env
	if p.HomeDir != "" {
		cmd.Dir = p.HomeDir
	}
	// Its own process group, so whatever a start-up file launched ends with the shell.
	ConfigureCommand(cmd)
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = time.Second
	began := time.Now()
	err := cmd.Run()
	took := time.Since(began)
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return took, true, nil
	}
	var exit *exec.ExitError
	if err != nil && !errors.As(err, &exit) {
		return took, false, err
	}
	// A failing start-up file still leaves a measured start.
	return took, false, ctx.Err()
}

// AccountShell is the login shell in the account's own record. A service may run without SHELL.
func AccountShell() string {
	if current, err := user.Current(); err == nil {
		if shell := recordedShell(current.Username); shell != "" {
			return shell
		}
	}
	if shell := os.Getenv("SHELL"); shell != "" {
		return shell
	}
	return "/bin/sh"
}

func recordedShell(username string) string {
	if runtime.GOOS == "darwin" {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		out, err := exec.CommandContext(ctx, "/usr/bin/dscl", ".", "-read", "/Users/"+username, "UserShell").Output()
		if err != nil {
			return ""
		}
		return strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(string(out)), "UserShell:"))
	}
	data, err := os.ReadFile("/etc/passwd")
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(data), "\n") {
		if fields := strings.Split(line, ":"); len(fields) == 7 && fields[0] == username {
			return strings.TrimSpace(fields[6])
		}
	}
	return ""
}

func bareShellArgs(name string) []string {
	switch name {
	case "zsh":
		return []string{"-f"}
	case "bash":
		return []string{"--noprofile", "--norc"}
	case "fish":
		return []string{"--no-config"}
	}
	return nil
}

// shellStartFiles lists what a login, non-interactive shell reads, in order. Bash profiles commonly
// load ~/.bashrc themselves, so it is included.
func shellStartFiles(name, home string, env []string) []string {
	in := func(dir string, files ...string) []string {
		paths := make([]string, len(files))
		for i, file := range files {
			paths[i] = filepath.Join(dir, file)
		}
		return paths
	}
	switch name {
	case "zsh":
		dir := home
		if custom := envValue(env, "ZDOTDIR"); custom != "" {
			dir = custom
		}
		return append(append([]string{"/etc/zshenv"}, in(dir, ".zshenv", ".zprofile", ".zlogin")...), "/etc/zprofile")
	case "bash":
		return append(in(home, ".bash_profile", ".bash_login", ".profile", ".bashrc"), "/etc/profile")
	case "fish":
		extra, _ := filepath.Glob(filepath.Join(home, ".config/fish/conf.d/*.fish"))
		return append(in(home, ".config/fish/config.fish"), extra...)
	}
	return append(in(home, ".profile"), "/etc/profile")
}

func envValue(env []string, key string) string {
	if env == nil {
		return os.Getenv(key)
	}
	for _, entry := range env {
		if value, ok := strings.CutPrefix(entry, key+"="); ok {
			return value
		}
	}
	return ""
}

// The first entry that matches a line names it, so the general ones come last.
var shellStartOffenders = []struct {
	what    string
	pattern *regexp.Regexp
}{
	{"nvm", regexp.MustCompile(`\bnvm\.sh\b|\bnvm (use|alias|install)\b`)},
	{"conda", regexp.MustCompile(`\bconda(\.sh|\b.*\b(hook|activate))`)},
	{"pyenv", regexp.MustCompile(`\bpyenv\b.*\binit\b`)},
	{"rbenv", regexp.MustCompile(`\brbenv\b.*\binit\b`)},
	{"SDKMAN", regexp.MustCompile(`\bsdkman-init\.sh\b`)},
	{"shell completions", regexp.MustCompile(`\bcompinit\b`)},
	{"Oh My Zsh", regexp.MustCompile(`\boh-my-zsh\.sh\b`)},
	{"Homebrew's environment", regexp.MustCompile(`\bbrew shellenv\b`)},
	{"another program's output", regexp.MustCompile("\\beval\\s+[\"']?(\\$\\(|`)|\\|\\s*source\\b|\\b(source|\\.)\\s+<\\(")},
}

// shellStartCauses names the lines most likely to be slow. It reports the file, the line number and
// the tool, never the line itself: a personal start-up file can hold secrets.
func shellStartCauses(name, home string, env []string) []string {
	byRank := make([][]string, len(shellStartOffenders))
	for _, path := range shellStartFiles(name, home, env) {
		// Opening a named pipe would wait for a writer that may never come.
		if info, err := os.Stat(path); err != nil || !info.Mode().IsRegular() {
			continue
		}
		file, err := os.Open(path)
		if err != nil {
			continue
		}
		shown := path
		if rel, err := filepath.Rel(home, path); home != "" && err == nil && !strings.HasPrefix(rel, "..") {
			shown = "~/" + rel
		}
		// One line per tool is enough to find it. A loader often spans several.
		seen := make([]bool, len(shellStartOffenders))
		scanner := bufio.NewScanner(file)
		for number := 1; scanner.Scan(); number++ {
			line := strings.TrimSpace(scanner.Text())
			// path_helper is part of macOS, on every Mac, and quick.
			if strings.HasPrefix(line, "#") || strings.Contains(line, "path_helper") {
				continue
			}
			for rank, offender := range shellStartOffenders {
				if !offender.pattern.MatchString(line) {
					continue
				}
				if !seen[rank] {
					seen[rank] = true
					byRank[rank] = append(byRank[rank], fmt.Sprintf("%s line %d loads %s", shown, number, offender.what))
				}
				break
			}
		}
		file.Close()
	}
	var causes []string
	for _, found := range byRank {
		causes = append(causes, found...)
	}
	return causes[:min(len(causes), maxShellCauses)]
}

func shellStartWarning(info *protocol.ShellStartInfo, limit time.Duration) string {
	took := fmt.Sprintf("takes %.1f seconds to open", float64(info.StartMs)/1000)
	if info.TimedOut {
		took = fmt.Sprintf("did not open within %.0f seconds", limit.Seconds())
	}
	warning := fmt.Sprintf("This account's %s %s. Programs that open one for each command, as agents do, wait that long every time.", info.Shell, took)
	if len(info.Causes) > 0 {
		return warning + " Likely cause: " + strings.Join(info.Causes, "; ") + "."
	}
	return warning + " Check its start-up files."
}
