### Fixes

- Claude's own "You've hit your limit" sentence no longer appears as an ordinary reply when Claude starts a turn by itself after a usage-limit stop.

## Maintenance review

Claude Code answers a rate-limited turn with a synthetic reply, which the Claude provider holds back until the turn's result says whether it was an error. A usage-limit stop reported the sentence in its failure and returned without clearing the held reply. A foreground turn clears it when it starts, but a turn Claude starts by itself, as when a background task wakes it, does not, so its first message released the stale sentence as an ordinary assistant reply. The stop now clears the held reply. The error-result suite gains one case, with a self-started turn scripted after a stopped one; it fails without the change. Stop rows rebuilt from Claude's transcript after a restart are a separate fault and are not changed here. No inventory entry changes: Quota stops and schedule admission already describes a stop as pausing the task. README overview and onboarding are unchanged; no protocol change. Daemon only; not installed.
