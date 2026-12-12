### Fixes

- Recheck the naming account when Rename opens so a concurrent request or a previous dialog cannot supply another account's suggestions.

## Maintenance review

Reconciled automatic names with the existing workspace suggestion service. Both Rename dialogs ask the host for suggestions on opening. The host shares results for matching prompts and naming accounts. Updated the automatic naming entry and metadata generation guide. No onboarding change.

Workspace and worktree naming now wait for the resolved first thread and use one metadata configuration snapshot. Expired requests leave the queue before generation. A timed-out suggestion keeps its slot through cleanup even if the provider refuses interruption. A failed close with a live agent keeps the slot occupied and stops fallback. Background thread naming requires a tool-less launch. Manual settings describe configured fallbacks and the background naming restriction.
