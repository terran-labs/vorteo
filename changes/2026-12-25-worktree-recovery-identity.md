### Maintenance

- After a crash during the automatic removal of a merged worktree, which stays off, the Host changes nothing unless it can prove which folder it has. The storage report no longer waits for a server ID file that cannot be read.

## Maintenance review

Scope: the two findings of the third independent read.

- **Which folder it is.** The note also holds the folder's file number. Before a restore, a move or a change to Git's entry, that number and the folder's `.git` file must match the note, Git must still know the worktree, and exactly one of its two places may be taken. Otherwise both folders, Git's entry and the note stay as they are, and the log names them. Before, a folder in the second place could make Git's entry point at it, although the worktree had never moved.
- **Server ID.** The report and `createWorktree` read it without blocking the process, through the existing reader for small regular files. That one refuses a pipe or a link instead of waiting for it.

No wire change. Notes of the earlier form were never written by a released version, and one would be left alone and named in the log. Reverting this commit brings the findings back, so revert the removal with it. Task delivery and the inventory are updated; the README overview is unaffected.
