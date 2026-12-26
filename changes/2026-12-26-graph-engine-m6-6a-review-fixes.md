### Maintenance

- Tightened Milestone 6 Slice 6A invariants across dynamic signal waits, Host work-item claim serialization, and service-owned run confinement following independent review. Graph runs stay off unless a Host turns them on.

## Maintenance review

Codex review fixes for Milestone 6 Slice 6A (on top of `6b14a8eb1`).

- `packages/server/src/server/runs/service.ts`: serialize all `launchRun` starts by `runId` (claimed and unclaimed), require a matching `workItem` before retaining a claim on `RunAlreadyExistsError` (`isLiveWithClaim`), enforce `allowedRootDirectory !== undefined` (rejecting empty/relative roots), and use `path.relative` containment in `pathInside` so `"/"` works cleanly.
- `packages/server/src/server/runs/locks/host-claims.ts`: track in-flight `base.take()` and `base.renew()` operations independently of TTL expiry so `guardLeanTurnOn` never admits Lean while an acquisition is still pending, and recheck `isLeanOn` when `base.take()` resolves (releasing immediately and refusing if Lean became active).
- `packages/server/src/server/runs/graph/signal.ts`, `packages/server/src/server/runs/ports/signal-wait.ts`, `packages/server/src/server/runs/daemon/signal-host.ts`: split `workflow-run` templates on `@` before named-value substitution so `{workflow}` cannot inject a commit selector; validate persisted `wait.json` target/commit consistency during recovery and fail cleanly without polling on conflict; recover older `wait.json` files without `target` via `readLegacyFixedSignal` so literal check names like `test {linux}` and `@<40-hex>` keep working unchanged.
- Updated `docs/graph-engine.md` (lines for Pause/Resume service actors, threadless owner questions, and For each dynamic signal waits) and clarified `changes/2026-12-26-graph-engine-dynamic-waits.md`.
- Added red-then-green regression tests in `service.test.ts`, `locks.test.ts`, `signal-wait.test.ts`, and `signal-host.test.ts`. No protocol or wire schema changed. README unchanged because graph runs stay off unless a Host turns them on.
