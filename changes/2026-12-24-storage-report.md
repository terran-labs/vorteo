### Improvements

- `npm run storage:report` lists every worktree with its threads and the one reason it must stay, and says which could be freed. With `--measure` it also adds up sizes and counts files, dependency folders apart. It removes nothing, and a time limit or Ctrl-C ends it early.

### Maintenance

- Checking whether a branch's work is on `main` is much faster for merged branches, in the archive check, the cleanup script and the report alike.

## Maintenance review

Scope: new `worktree-storage/` (`examine.ts`, `threads.ts`, `sizes.ts`, `report.ts`) and `scripts/storage-report.ts` in the server package. The meaning of "published", the worktree list parser, the protected branches and the names of unfinished Git operations moved into `utils/published-work.ts`, which the delivery scripts and the daemon both import; the scripts' own tests pass unchanged. An ancestor of the target, or a branch whose merge changes nothing, now answers before `git cherry`, with the same result. The daemon's existing loss check decides what is unsaved. The report changes no file, branch or record, does not fetch and takes no optional Git lock; no wire or stored-data change. Measuring runs only when asked for, with a time limit and a stop that also ends `du`. Reverting this commit removes the report and restores the scripts' own copies. Task delivery and the inventory are updated; the README overview is unaffected.
