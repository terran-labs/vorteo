### Maintenance

- The storage report and the automatic removal of merged worktrees, which stays off, are stricter after an independent review: proof of who made a worktree, plain commit ancestry, build output and logs kept, and a removal that survives a crash.

## Maintenance review

Scope: the six findings of the independent review.

- **Proof of creation.** Vorteo's lock no longer counts. The Host needs its own workspace record with the marker it wrote, or the ID of one of its threads, which `scripts/task-worktree.mjs` now writes into Git's folder for a new worktree.
- **Ignored files.** The daemon's loss check has a stricter mode for removals nobody is asked about. It keeps `build`, `dist`, `.cache`, test reports and logs. Archiving is unchanged.
- **Merged.** The report and the Host ask for commit ancestry and have Git write nothing. The delivery scripts have their own check back, which tries `git cherry` first.
- **Saved lists.** The Host removes nothing when its projects or workspaces did not load cleanly.
- **Removal.** New `set-aside.ts`: the folder moves aside for a complete last check, and a note in the Host's home lets the next start finish or undo what a crash cut off. That start step also runs with the setting off, where it only looks for the note. Recently archived workspaces and threads and recently closed terminals count as use.
- **Time limit.** Git commands take a stop signal, and the report checks it before every read.

No wire change. New files are the note, and one small file each for the maker and the last terminal in Git's own folder for a worktree; older versions ignore them. Reverting this commit brings the findings back, so revert the removal with it. Task delivery and the inventory are updated; the README overview is unaffected.
