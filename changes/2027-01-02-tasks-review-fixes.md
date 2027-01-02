### Fixes

- Archiving a sub-agent no longer crashes the thread. The Archived section built new rows on every read, which made the page render forever.
- A task whose dependencies were cleared stops showing the old ones in threads that are not open.
- The Archived section of a thread's Tasks card loads up to 500 tasks instead of 100, and the category list on the Tasks page no longer draws a second, short border.
- Task cards on the Tasks page are as tall as their content on a phone instead of mostly empty.

## Maintenance review

Moved the archived sub-agent selector into `use-archived-rows.ts` with a test that failed on the old selector. README, onboarding and setup docs are unaffected. Added a browser test that opens a real 3D model, checks that drawing stops when idle, and checks that files from other sites are never requested.
