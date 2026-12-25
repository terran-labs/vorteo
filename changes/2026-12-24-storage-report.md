### Improvements

- `npx tsx --conditions=source packages/server/scripts/storage-report.ts` lists every worktree with its threads and the one reason it must stay, and says which could be freed. With `--measure` it also adds up sizes and counts files, dependency folders apart. It removes nothing, and a time limit or Ctrl-C ends it early.

## Maintenance review

Scope: new `worktree-storage/` (`examine.ts`, `threads.ts`, `sizes.ts`, `report.ts`) and `scripts/storage-report.ts` in the server package. The worktree list parser, the protected branches and the names of unfinished Git operations moved into one file that the delivery scripts and the daemon both import; the scripts decide what is published as before. The daemon's existing loss check decides what is unsaved. The report changes no file, branch or record, has Git write nothing, does not fetch and takes no optional Git lock; no wire or stored-data change. Measuring runs only when asked for, with a time limit and a stop that also ends `du`. Reverting this commit removes the report. Task delivery and the inventory are updated; the README overview is unaffected.
