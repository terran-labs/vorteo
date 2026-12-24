### Features

- The Host tells the thread list when the thread that started a sub-thread was told of its latest stop (`stopSeenByParentAt`) and when that starter next finished a turn (`stopHandledByParentAt`). They show the starter was told and got through a turn, not that it read the result.
- Thread rows can carry `resultSummary`, the opening sentence of the reply that ended the latest turn, as plain text of at most 200 characters.
- An open turn whose provider has sent nothing for 15 minutes, with nothing on record that explains the silence, carries `quietSince`. A turn inside a tool call, waiting for an approval, paused at a usage limit or running a sub-agent is never marked.
- Workspace descriptors carry `terminalFinished` while a terminal has finished and not been looked at, so an app can tell that from a finished thread.
- `starterUnableToAct` is the one shared rule for "this sub-thread's starter cannot act on its result".

### Known limitations

- The two starter times stay absent for a starter that polls instead of waiting for the Host's report, and for a starter on another Host.
- `quietSince` is kept in memory and watches only turns the Host started, so a turn picked up after a Host restart is not marked.
- Threads that stopped before this change have no `resultSummary` until their next turn ends.

## Maintenance review

Scope: additive protocol fields on agent snapshots and workspace descriptors with four capability flags (`agentStopSeen`, `agentResultSummary`, `agentQuietSince`, `workspaceTerminalFinished`), the shared `starterUnableToAct` rule, four stored record fields written only by `AgentStorage.updateStopFacts`, the manager's turn hooks and one-minute quiet sweep, and the finish-subscription dispatch callback. Older clients ignore the fields and older daemons omit them; older daemons reading a newer record drop the stored fields, which only loses the facts. No app change is in this commit: the rows that show these facts are separate work. The inventory gains the "Sub-thread list facts" entry and the compatibility guide a section of the same name. README overview and onboarding are unchanged. Rollback: revert this commit; no migration is needed and the stored fields are ignored.
