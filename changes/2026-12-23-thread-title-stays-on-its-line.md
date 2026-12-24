### Fixes

- A thread's title can no longer show a line of its own above Accept. Line breaks in a title become spaces in approvals, in "Under review by" and "Reviewed by", and in the lines that say which threads a restart waits for.

## Maintenance review

A thread sets its own title, and only its ends were trimmed. Text that may take two lines draws a line break, so a title could put a sentence of the thread's choosing on a separate line, where it reads as Vorteo's. `onOneLine` in `packages/app/src/utils/one-line.ts` removes the breaks where a title goes into one of Vorteo's own sentences. What is stored does not change, and titles that draw on one line were not affected. A thread's own words that show in full, such as its reason for asking, are unchanged. Updated the Open questions inventory entry. README unaffected.
