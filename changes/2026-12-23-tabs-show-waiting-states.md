### Improvements

- Thread tabs, the command palette and the link to a parent thread show Waiting, Usage limit and Unfinished again, with the same mark as the thread's line in the sidebar. A thread that is only recorded as running, with no live work, no longer shows the turning ring. A tab also shows Working while one of the thread's helpers works, as its sidebar line does; before, a tab showed only the thread's own work.

## Maintenance review

The sidebar line's rule in `workspace-agent-activity.ts` is now one function, `threadState`, and `threadStatusState` gives its result to `useAgentDescriptor`. A tab reads the state the shared index already worked out for the line, so nothing is walked again; a thread without a line follows the same rule by itself. The hook selects only the resulting state, so a tab redraws when its own state changes. `buildAgentDescriptor` takes the state instead of the facts behind it, and its state cases moved to the shared function's tests. Updated the "One status language: words and marks" inventory entry. The README overview is unaffected.
