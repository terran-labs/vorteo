### Fixed

- The sidebar grouped by status now lists threads instead of Spaces wherever the Host files threads in folders. Several threads can share one Space, and its row was named after the first of them, so the open thread could appear under another thread's name. Each row now has its thread's own title, state, menu and click target; a Space without a thread keeps its own row.
- Keyboard numbers, next and previous, Show more and the focused folder follow threads in this view, so they no longer open whichever thread the Space last showed.

### Improved

- Every status group lists the most recently used thread first. The order came from the record's last write, which background upkeep changes, so a thread untouched for weeks could sit above one used today. Hosts now send the last activity time of a stored thread; with an older Host the order falls back to the record time.

## Maintenance review

Scope: `packages/app/src/workspace-status/status-threads.ts`, `use-status-threads.ts`, the sidebar's status view model, projection, shortcuts and group fold, `components/sidebar/status-thread-row.tsx`, the optional `lastActivityAt` in `packages/protocol/src/messages.ts` and its server projection. The inventory gains Folder sidebar threads by status, the archive shortcut entry names the status list, and `docs/protocol-compatibility.md` records `COMPAT(agentLastActivity)`. Known limitations: these rows match the folder list, so a Space's diff counts and pull request number are not repeated on them, and a working terminal in a Space whose threads are all quiet does not read Working here. README unchanged.
