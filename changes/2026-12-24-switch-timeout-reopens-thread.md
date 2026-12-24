### Fixed

- A thread no longer stays stuck on "Claude session is closed" after an account switch or reload gives up waiting for its old session to close. Once that close finishes, the thread reopens on its next message. Before, every message failed until someone switched its account again.

## Maintenance review

Scope: `closeReloadedSession` in `agent-manager.ts`. When the close outlives `reloadSessionCloseMs`, the refresh still fails and the thread still keeps its session until the close finishes, so a native writer is never orphaned. `releaseAfterLateClose` then closes the thread's runtime as a release, the way idle release does, unless a retry already replaced the session or a run (a Stop recovery) is in flight. One regression case added beside the existing late-close retry test. A close that never finishes still needs a retry. The timeout is unchanged; Claude's own close can take longer than it by design. No wire change. No inventory entry is affected. README is unchanged.
