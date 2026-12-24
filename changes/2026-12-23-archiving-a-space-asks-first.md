### Fixes

- Archiving a Space now always asks first when it holds threads. The question says how many threads will be archived, how many of them are elsewhere in the sidebar, and how many are running and will be stopped. An empty Space is still archived at once, and archiving a single thread still offers Undo.

## Maintenance review

`useWorkspaceArchive`, which every Archive on a Space goes through, asked only for a worktree with unsaved work. It now passes the threads (`workspace/archive-threads.ts`, new) to the same question for every kind of Space. Which Spaces go is now one function, `workspacesArchivedWith`, for the archive and the count. The worktree's checks and what the Host may delete are unchanged. `use-workspace-archive.test.tsx` gains four cases: a Space that is no worktree names its threads and archives nothing after a no, asks while threads load, a linked environment is counted alone, and an empty one is archived without a question. The inventory gains "Archiving a Space asks first". README unaffected: it does not describe archiving a Space.
