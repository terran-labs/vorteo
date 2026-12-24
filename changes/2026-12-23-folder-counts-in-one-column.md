### Fixes

- The number of threads in a folder stands in one column at the sidebar's right edge again, instead of behind each name. In the docked themes.

## Maintenance review

`FolderCount` in `folder-row.tsx` draws the number after the row's controls, with the look a Space's number had, and keeps its place where there is none. It is a drawing change with no rule in it, so no test is added; the pictures show it. The inventory has a Folder sidebar count column entry. README unaffected.
