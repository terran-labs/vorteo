### Improvements

- In Strata, an open folder no longer repeats the state of the threads listed right below it, and a folder whose threads are all idle shows no grey dot. A closed folder still shows its most urgent state.

## Maintenance review

`FolderState` in `list/folder-row.tsx`, only in a docked frame with the Thread rows setting on `mark`; floating frames, and `word`, draw folders as before. The Thread rows entry of the inventory says so. README unaffected.
