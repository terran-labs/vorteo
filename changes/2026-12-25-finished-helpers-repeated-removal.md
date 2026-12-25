### Fixes

- Text you had not sent to a helper now also stays when the server reports twice that the helper was archived with its parent.

## Maintenance review

Scope: `runtime/directory-sync/internal/agent-store.ts`. A thread that the app's directory no longer holds can be reported as removed again, and that leaves its draft alone. Deleting a thread still clears its draft. The inventory entry already describes the behavior and needs no change; the README overview is unaffected.
