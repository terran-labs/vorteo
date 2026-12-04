### Fixes

- Agent wire snapshots no longer include unused `systemPrompt` and `daemonAppendSystemPrompt` blobs from `persistence.metadata`, reducing agent-directory and `agent_update` payload sizes while preserving those fields in on-disk persistence for session resume.

## Maintenance review

Server-only change in `packages/server/src/server/agent/agent-projections.ts` (`projectPersistenceHandleForWire`) and `packages/server/src/server/agent/agent-projections.test.ts`. No `docs/vorteo-customizations.md` inventory change needed. Verified with focused server unit tests (`agent-projections.test.ts`, 27 passed), `oxlint`, `oxfmt --check`, and `@getpaseo/server` `typecheck`. Requires Host and Dev daemon installation through Builds' tracked source-update workflow.
