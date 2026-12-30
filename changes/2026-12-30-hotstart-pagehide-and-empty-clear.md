### Fixes

- Flushed pending web hot-start snapshot writes immediately on `pagehide` and hidden `visibilitychange` so reloads or backgrounding right after an archive or edit do not keep a 1.5-second stale startup copy.
- Cleared a Host's persisted hot-start snapshot once all of its hydrated workspaces, projects, and active threads are empty (and omitted archived/removed threads from active-timeline capture) so an empty Host no longer flashes its last archived row on cold reload.

## Maintenance review

Scope: `packages/app/src/runtime/hot-start-cache.ts`, `packages/app/src/runtime/directory-sync/index.ts`, and `packages/app/src/runtime/hot-start-cache.test.ts`. Verified with `hot-start-cache.test.ts`, `directory-sync/index.test.ts`, `oxfmt`, `oxlint`, and full monorepo `typecheck`. README unchanged.
