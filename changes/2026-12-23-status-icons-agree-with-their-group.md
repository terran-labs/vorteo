### Fixes

- A row in the sidebar's status view shows on its project icon the state it is grouped under. A thread that waits no longer carries the green Ready to review dot, and its hover card says Waiting too.
- A Factory worker that finished its turn stays under Idle in the status view, and a project folded over it no longer shows green.

## Maintenance review

The project icon on a row outside its project now reads the shared status rule, as the plain mark does, with the held clock first; pinned rows with an icon follow it too. The hover card's exception for such rows is gone, with the `showProjectIcon` property that served only it. The shared rule takes the workspace's Factory issue into account, so rows, hover cards, the status view and folded projects agree that a finished Factory turn is Idle. App only: no protocol, daemon or stored-data change. The One status language entry of the inventory describes it. README unaffected: it does not describe status marks.
