### Fixes

- A merged workspace that is kept because archiving would lose a file is no longer checked again on every Git update. The Host checks it again when its pull request or head commit changes.

## Maintenance review

Scope: `auto-archive-on-merge/`. `archiveIfSafe` now returns `"kept-for-files"` when the loss check refuses, and `setupAutoArchiveOnMerge` remembers that per worktree directory with the pull request and head commit, in memory, in a bounded cache. A later snapshot with the same three returns before the forced snapshot and the loss check. Known limit: deleting an ignored stray file changes none of the three, so the workspace then stays until a new commit or another pull request, or is archived by hand. With thread folders on, the thread rule is unchanged. One case was added to `index.test.ts`; it fails without the change. The archive inventory entry is updated; the README overview is unaffected.
