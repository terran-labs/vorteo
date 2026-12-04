### Fixes

- Skip no-op provider snapshot refreshes on idempotent installation account sync replays, stop fetching provider snapshots for unmounted workspaces, preserve the in-memory provider snapshot cache across storage errors, and enable WebSocket per-message deflate compression on the daemon server.

## Maintenance review

Targeted server and app tests verify idempotent account delivery replays do not trigger `onApplied`, unmounted workspace hash announcements only mark cached queries stale without fetching, in-memory snapshot bodies survive persistent storage failures under a bounded LRU cap, and WebSocket clients negotiate `permessage-deflate` or fall back cleanly without compression.
