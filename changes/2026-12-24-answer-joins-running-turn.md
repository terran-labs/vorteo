### Improvements

- An answer to a question now reaches a thread that is in the middle of a turn straight away, when its provider accepts messages mid-turn (Claude, Codex, OpenCode, OMP, Pi and plugin providers that advertise it). The turn is not stopped or replaced. With other providers, such as Copilot, Cursor, Kimi and Kiro, the answer waits for the turn to end as before.
- An answer never overtakes a message queued before it: with anything queued ahead, the answer waits its turn as before.

## Maintenance review

Scope: a named claim in the queue store, `joinRunningTurn` in the delivery worker, the `canJoin` and `join` port methods in `agent-delivery.ts`, and the call after an answer is queued in `service.ts`, with one case in `delivery.test.ts`. The answer keeps its stable message ID and is accepted through the store's ordinary settlement, so a repeat is a no-op. Only the item at the front of the queue can join. A refused hand-off leaves the item queued; a failure after the provider was asked leaves it uncertain for the existing history check. Nothing joins while the queue is paused, held for a restart or a profile switch, showing a delivery error, or while another item is being delivered. Not covered by a test: the port's call into the steer path, and a real provider.
