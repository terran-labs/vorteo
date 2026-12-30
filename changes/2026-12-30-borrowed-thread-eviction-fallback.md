### Fixes

- Graph runs checking whether a notice is already in a closed thread's timeline now fall back to loading the thread if its retained in-memory timeline is evicted during the registry lookup await.

## Maintenance review

Scope: `createBorrowedThreadHost` in `packages/server/src/server/runs/daemon/borrowed-thread-host.ts` passes a fallback callback to `readSavedTimelineRows` to detect mid-lookup eviction and fall through to `ensureAgentLoadedForTimeline` instead of throwing unavailable storage, covered by a regression test in `thread-host.test.ts`. No protocol, storage, or UI change.
