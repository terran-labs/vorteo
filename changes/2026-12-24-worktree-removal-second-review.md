### Maintenance

- The automatic removal of merged worktrees, which stays off, no longer deletes anything after a crash. It brings the worktree back and checks it like any other. It also needs proof that this installation made the worktree, and reads every file once more right before it deletes.

## Maintenance review

Scope: the four findings of the second independent read.

- **After a crash.** The next start deletes nothing. It moves the worktree back, and restores missing tracked files first when the deletion had begun. With the setting off, such a half-deleted folder stays untouched and the log names it. Only Git deletes a worktree now; what it refuses to delete comes back. Each removal has its own note in `worktree-removals/`, so one that cannot be settled holds up no other.
- **Last check.** Files, commits and users are all read a second time in the folder's new place, right before Git deletes it.
- **Proof of creation.** `createWorktree` writes the installation's server ID into its marker, as the optional `madeBy`. A marker without it, or with another ID, proves nothing, whatever a workspace record says. Existing worktrees therefore stay.
- **Time limit.** The report stops waiting for a file read that hangs. An abort signal alone does not end one that hangs while the file is being opened, and Node cannot exit while one is pending, so the report's command ends itself five seconds after the limit.

No wire change. An older version ignores `madeBy` and drops it when it rewrites the marker, which keeps that worktree. The notes are new, and nothing read their earlier form. Reverting this commit brings the findings back, so revert the removal with it. Task delivery and the inventory are updated; the README overview is unaffected.
