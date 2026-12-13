### Fixes

- Restore a hosted Claude thread’s current background work after a daemon restart or a gap in the host’s event replay.
- Keep Lost outcomes visible when reopening a closed thread’s history, and preserve the thread’s activity time when idle release leaves its finished rows unchanged.

## Maintenance review

Updated the Background work inventory and protocol guide for hosted recovery and closed-thread reads. The list stays out of the daemon’s saved records and the client’s saved replica. The first timeline read restores an unchanged list after a page reload. A delayed reply at the same activity timestamp preserves a directory list received during the request. README setup and onboarding are unchanged.
