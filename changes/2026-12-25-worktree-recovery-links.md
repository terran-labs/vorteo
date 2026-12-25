### Maintenance

- After a crash during the automatic removal of a merged worktree, which stays off, the Host does not follow links when it looks for the folder, and keeps its note as long as the folder may still be there.

## Maintenance review

Scope: the two findings of the fourth independent read, both in `worktree-storage/set-aside.ts`.

- **Links.** A link or a file in either of the worktree's two places stops the recovery before it changes anything. Before, a link to the worktree counted as the folder itself, and one that leads nowhere counted as a free place.
- **When the note goes.** Only when the folder is in neither place and Git no longer knows it, or when a different folder in the usual place and an entry of Git's name each other. Before, a half-deleted folder that somebody had moved back lost its note. A separate clone in the usual place is no such proof, so the note stays and the log names it.

No wire or stored-data change. Reverting this commit brings the findings back, so revert the removal with it. Task delivery and the inventory are updated; the README overview is unaffected.
