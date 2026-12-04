### Fixes

- Lean Factory paused cleanup now settles already-closed legacy local runner records and stale held claims, deadlines, and pending events for GitHub-closed issues after a repository transitions to machine coordination, while preserving remote branches, runner workspaces, foreign custody, and unrelated sessions.
- Operational Factory Lead reply capture now accepts a single trailing fenced or standalone JSON decision object (failing closed in bounded time on brace-heavy or fence-heavy malformed replies and multi-decision ambiguity), clarifies the tool-less Lead decision schema in its brief, and replaces infinite invalid-reply reconcile loops with bounded turn-bound correction prompts.

## Maintenance review

Adds fail-closed reconciliation in `pause.ts` serialized through a shared `ProjectFactoryStateStore` lifecycle lock across `beforeCommit` and the ledger rename, pinned released leases, pinned `held` claims, and pinned event/deadline IDs with `{ status: 200, body }` GitHub verification, plus a budgeted scanner with strict ASCII-whitespace CommonMark fence-delimiter tracking and direct offset validation in `operation-runtime.ts` and contiguous same-turn `getLastAssistantMessageReceipt` / `factoryAcceptanceReplySeq` tracking in `agent-manager.ts`, `agent-storage.ts`, and `runner-adapters.ts`. README overview and onboarding are unchanged.
