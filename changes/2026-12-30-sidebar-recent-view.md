### Added

- The sidebar can list every thread by when you last wrote in it, newest first, under Today, Yesterday, This week, This month and Older. Grouped by status, a thread leaves its place whenever its state changes; in Recent the state changes only the mark on its row, and only your own message moves a thread. Turn it on with the new button in the sidebar header, in Display under Grouping, or with "Show recent threads" in search. It is offered where the Host files threads in folders.

## Maintenance review

Scope: `packages/app/src/hooks/sidebar-recent-view-model.ts`, `use-local-day.ts`, `folders-view/directories/sidebar-list-mode.ts`, the sidebar's projection, header, status list, Display menu and command palette entries. App only: the choice is the existing `sidebarViewMode` word with the new value `recent`, which an older client reads as the folders, so no protocol or Host change is needed. The inventory gains Folder sidebar threads by recency. Known limitations: a Space without a thread is not listed, a thread that another thread started inside the same Space shows on its starter as in the other lists, and each period shows 20 threads until Show more is pressed. README unchanged.
