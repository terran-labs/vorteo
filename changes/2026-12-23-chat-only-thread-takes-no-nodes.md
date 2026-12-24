### Fixes

- A chat-only thread no longer accepts a Node. It has no tools to use one with, so the change is refused with a plain sentence. Removing a Node it still holds works as before.

## Maintenance review

Security boundary (Node access). `resolveNodeAccess` refuses an attach, a re-pin or a primary Node when the thread's saved `toolAccess` is `none`, for open and closed threads. Clearing the list stays possible, because a switch to a chat-only profile clears it that way. This restores the earlier version's rule and its sentence. The reply is the existing refused update; no wire field changes.

Tests: `lifecycle-command.test.ts` gains one case for an open and one for a closed thread. The [Nodes guide](../docs/nodes.md) states the rule; no inventory entry changes. README unaffected.
