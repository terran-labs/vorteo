### Fixed

- The Host no longer exits when it stops an agent session, a git command or a worktree setup command and the small system program that lists processes is missing or cannot start. It then stops only that process.

## Maintenance review

Scope: `utils/tree-kill.ts` and `daemon-instance.ts` in the server package. The `tree-kill` package starts `pgrep` or `ps` without an error listener, so a failed start was an uncaught error, which ends the daemon, and the stop never finished. On macOS and Linux `killProcessTree` now lists the processes itself with one `ps` call that has a time limit, still reaches children in process groups of their own, and falls back to the process itself. The limit is 15 seconds, because a slow listing on an overloaded machine must not leave the children running. A forced daemon stop typed in a terminal of that same daemon stops the daemon, but the terminal closes before the command can report it. Windows keeps the package, which already handles that failure. The forced daemon stop in the desktop app and the CLI uses the same function. One version check test got a longer time limit for busy machines. No wire, storage or interface change. README overview and onboarding are unchanged.
