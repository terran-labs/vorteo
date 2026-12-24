### Fixes

- A folder's name in the sidebar is bright again when something in it waits for you, and grey otherwise. In the docked themes.

## Maintenance review

A Space's row did this before the folder sidebar. `FolderRollup` gains `wantsYou`, asked of each thread with `threadWantsYou`, the rule that brightens a thread's own title, and the row's marks follow the name's tone. An open question alone brightens nothing, as before: it has its own count. The two roll-up cases in `rows.test.ts` now also check `wantsYou`. The inventory has a Folder sidebar bright names entry. README unaffected.
