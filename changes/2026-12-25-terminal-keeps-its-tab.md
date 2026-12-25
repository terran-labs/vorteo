### Fixes

- A terminal started from New thread keeps its tab when you switch to another workspace before it is ready. It used to keep running with nothing on screen to reach it.

## Maintenance review

Scope: `new-workspace-screen.tsx` and `navigation-active-workspace-store`. The New thread screen skipped the whole hand-off once the user had moved on, and relied on the workspace to open standalone terminals by itself, which it no longer does. It now opens the tab in the new workspace without going there, and leaves the route, the remembered workspace and the phone's panels alone. While that workspace or the saved layout is still loading, the tab waits for the next visit, as it does for other links. App only; no wire or stored data change. README overview is unaffected.
