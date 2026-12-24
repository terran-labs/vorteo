### Features

- Rename a linked Node from Settings → Nodes, or with `vorteo node rename <nodeId> <name>`. Only the name this Host shows changes; the Node's id and pinned fingerprint stay, and it works while the Node is offline.

## Maintenance review

Adds the optional `nodes.rename.request`/`.response` pair, gated on the new `features.executionNodeRename` capability and mapped to `tunnel.manage` like linking and removing a Node. The request carries only a node id and a name; `ExecutionNodeRegistry.renameNode` changes the stored label and nothing else, without contacting the Node. The interface hides Rename on a Host that does not advertise the capability. One case in `hardening.test.ts` covers the permission, the request shape, identity staying fixed and the saved name. No Node daemon change, so no `node-*` release is needed. README is unchanged.
