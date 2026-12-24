### Fixes

- A Node change that waits behind another change to the same thread is checked again when it is saved. If the parent thread has lost the Node by then, the change is refused, and nothing of it is saved. Before, it was accepted and its certificate pin was reported.
- Accepting a Node's new certificate and attaching another Node at the same moment keeps both. Before, the later save put the old certificate back.
- Accepting a Node's new certificate on a closed thread saves it. Before, it was reported as done and lost.

## Maintenance review

Security boundary (Node access). `updateAgentCommand` hands `AgentManager.updateAgentMetadata` a function for Node changes, which runs inside the thread's lifecycle lane; name and label changes still pass plain values. The check reads the thread, its ancestors and the Node registry there and takes no other thread's lane, so lanes stay unnested. A parent's change saved after the check still narrows the child through the existing cascade, which waits behind it. `writeStoredMetadata` now counts a change of pins alone as a Node change. This restores what the earlier version did in `commitNodeMetadataUpdate`, with the maintainer's own check instead of a second one.

Tests: `agent-manager.test.ts` gains the refused queued grant and the re-pin with attach, on an open and a closed thread. `session.test.ts` and the fake in `lifecycle-command.test.ts` run the function. The [Nodes guide](../docs/nodes.md) describes the rule; no inventory entry changes. README unaffected.
