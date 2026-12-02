### Fixes

- Materialized unmounted workspace `providers_snapshot_update` hash announcements directly from local `providerSnapshotCache` without network fetches so workspace model pickers open warm, and tracked per-observer enabled transitions in `mountServerDataPushRouter` so re-enabled observers refetch invalidated workspace snapshots without looping on error re-renders.

## Maintenance review

Internal client query cache optimization only; preserves wire protocol, zero eager network fetches for uncached unmounted workspaces, and error-loop prevention.
