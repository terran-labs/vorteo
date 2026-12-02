### Fixes

- Invalidated the cached shared installation settings immediately when a save fails with a revision conflict (`409`), so updated concurrent values appear without waiting for the 60-second background poll.
- Propagated out-of-band shared settings writes (such as automatic browser time-zone reporting) directly into the React Query cache with a monotonic revision guard, preventing stale revisions from causing spurious `409` conflicts on subsequent saves.

## Maintenance review

Client-only shared settings cache synchronization; preserves conflict alerts and unsaved drafts while keeping React Query revisions monotonic across all writers.
