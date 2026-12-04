### Fixes

- Constructed explicit `persistence.metadata` fixtures in `projectAgentSnapshotSummary` unit tests so summary prompt stripping and input non-mutation assertions remain valid both standalone and when combined with full-snapshot prompt stripping.

## Maintenance review

Test-only fixture update; preserves all summary projection prompt-stripping and non-mutation assertions.
