### Improvements

- The folder list stays as quick with the new folder previews as it was before them. Resting on a folder's row still shows what is inside, and the list no longer redraws every folder each time a thread changes.

## Maintenance review

This puts the folder previews of #1149 on rows that redraw only when they change. The folder preview reads its data only while it is open, through `FolderPreviewProvider`. A thread's fold state, and whether a folder is empty or folded, are plain fields of the drawn rows, so a row still redraws only when something it shows changes. A closed hover card listens on its own trigger instead of the whole document, and double-click to rename no longer draws each row twice. Covered by `folder-rail.browser.test.tsx` and `drawn-rows.test.ts`. The Folder previews entry in the inventory says when the data is read. README unaffected.
