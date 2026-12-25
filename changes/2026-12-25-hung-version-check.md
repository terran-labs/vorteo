### Fixed

- An account whose command-line tool hangs when asked for its version no longer stays "loading". It becomes ready and can be picked, and a notice about a newer version is added later if the tool does answer.
- A command-line tool that does not answer a version check within a few seconds is stopped together with every process it started, so none is left running.

## Maintenance review

Scope: `provider-snapshot-manager.ts`, `harness-update-checker.ts`, `executable-resolution.ts`, `utils/spawn.ts` and `utils/promise-timeout.ts` in the server package. The check for a newer CLI ran after the refresh deadline had ended, without a limit of its own, and "ready" waited for it. A refresh now waits at most one second for it. `readVersionOutput` limits every version run to five seconds unless the caller sets another limit, and it and the availability probe use the new `execCommandTree`, which kills the whole process tree; before, the child of a launcher script outlived it. A tool that hangs still counts as installed. While a slow check runs, an earlier update notice is briefly missing. No wire, storage or interface change. README overview and onboarding are unchanged.
