package sys

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// A personal start-up file that loads a version manager once cost a busy Host eleven seconds per
// command, and nothing said so.
func TestShellStartProbe(t *testing.T) {
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash is not installed")
	}
	cases := []struct {
		name, profile string
		limit         time.Duration
		slow          bool
		timedOut      bool
	}{
		{name: "fast", profile: "export EDITOR=vi\n"},
		{
			name:    "slow",
			profile: "# . \"$NVM_DIR/nvm.sh\"\nexport TOKEN=secret-value\nsleep 0.9; . \"$NVM_DIR/nvm.sh\"\n",
			slow:    true,
		},
		// The sleep is a child that outlives the shell unless its whole group is stopped.
		{name: "hangs", profile: "sleep 30\n", limit: 700 * time.Millisecond, slow: true, timedOut: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			home := t.TempDir()
			if err := os.WriteFile(filepath.Join(home, ".bash_profile"), []byte(tc.profile), 0o600); err != nil {
				t.Fatal(err)
			}
			// A login shell does not read this one itself, but the search for a cause looks at it.
			if err := syscall.Mkfifo(filepath.Join(home, ".bashrc"), 0o600); err != nil {
				t.Fatal(err)
			}
			began := time.Now()
			info := ShellStartProbe{
				Shell:   bash,
				HomeDir: home,
				Env:     []string{"HOME=" + home, "PATH=/usr/bin:/bin", "NVM_DIR=" + home},
				Limit:   tc.limit,
			}.Run(context.Background())
			if info == nil {
				t.Fatal("no measurement")
			}
			if (info.Warning != "") != tc.slow || info.TimedOut != tc.timedOut {
				t.Fatalf("got %+v", info)
			}
			if tc.timedOut && time.Since(began) > 10*time.Second {
				t.Fatalf("a shell that hangs held the check up for %s", time.Since(began))
			}
			if tc.name == "slow" && !strings.Contains(info.Warning, "~/.bash_profile line 3 loads nvm") {
				t.Fatalf("the warning does not name the line: %q", info.Warning)
			}
			if strings.Contains(info.Warning, "secret-value") {
				t.Fatal("the warning repeats the start-up file's content")
			}
		})
	}
}
