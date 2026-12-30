### Improvements

- Bounded in-memory timeline retention for closed passive-history threads (default 32 threads / 100,000 rows, roughly a 330 MB V8 heap ceiling) so multi-day Host uptime no longer accumulates unbounded closed-thread timelines while keeping recently closed large threads warm for instant reopen.
- Fixed closed-thread timeline metrics double-counting by removing resumed and reloaded threads from the closed retained set and skipping live threads in metrics snapshots.

## Maintenance review

Scope: `AgentManager` now tracks genuinely closed passive-history (`claude` and `codex` family) native threads in an LRU set evicted only after real closes, pins retained timelines across reload, profile switch, and resume awaits so concurrent closes or low limits never wipe active or resuming threads, exempts non-passive and non-native threads, and clears `completeRetainedTimelines` when a thread resumes. No protocol, stored format, or UI change.
