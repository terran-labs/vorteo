### Fixes

- A merged workspace kept because archiving would lose a file is checked again after ten minutes, so it is archived once the file is gone.

## Maintenance review

Scope: `auto-archive-on-merge/index.ts`. The remembered refusal had no end, so a workspace whose ignored stray file was deleted stayed until a new commit or another pull request; before the refusal was remembered, the next snapshot archived it. The refusal now carries its time and holds for `KEPT_FOR_FILES_RECHECK_MS`, ten minutes, read from an optional `now` dependency that defaults to the system clock. The first snapshot update after that runs one check, and a new refusal starts the wait again. No timer runs: a workspace with no snapshot update is not checked. The refusal case in `index.test.ts` now also covers the wait. The archive inventory entry is updated; the README overview is unaffected.
