### Changed

- Timeline reads and agent listings allocate fewer temporary objects. Native file watchers enforce the inventory limit on incoming file events and use less memory during scans.
- Host logs identify early idle releases and report how long it takes to load saved threads and resume sessions.

## Maintenance review

The daemon reuses provider lists within each directory request and avoids copying whole timelines for single message lookups. Closing or removing a thread releases its queue signature. Coordinator shutdown clears project sync and release check timers. The wire format and onboarding are unchanged.
