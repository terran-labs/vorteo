### Fixes

- On the standard themes, a workspace no longer reads Ready to review because a thread that another thread started has finished. Its row, status group, Active count and hover card now agree with that thread's own line, which reads Done while its starter is there to read the result. A finished terminal, or a finished thread you started yourself, still reads Ready to review.

### Known limitations

- This needs a Host that says when a terminal has finished. On an older Host these workspaces keep reading Ready to review, so a finished terminal is never hidden.
- The By directory list, the command center and the phone outline keep their earlier reading, so a finished sub-thread can still read Ready to review there.
- On the first open after this update, the saved list of workspaces is empty until the Host answers. This happens once.

## Maintenance review

Maintenance review (2026-12-24): App only, on top of the Host's `terminalFinished` fact. `rowForStarted` moved from the folder list to `utils/workspace-agent-activity.ts`, and `threadRowBuilder` picks rows by what each thread has for the owner or by its own state alone. `deriveEffectiveWorkspaceStatus` takes `startedThreadsReadDone`, which callers set only off the docked Strata themes and only when `reportsFinishedTerminals` finds the `workspaceTerminalFinished` capability. The saved copy of the workspace list now requires `terminalFinished`, so rows saved by an older app are fetched again once. One four-case table added to the existing workspace view model tests, covering a finished terminal and an older Host, and one case to the saved-copy tests. Extended the "Threads nest under the thread that started them" inventory entry. Not checked on a screen at the time of writing. README overview and onboarding are unchanged. Rollback: revert this commit.
