### Features

- On the standard themes, an open thread with many started threads shows the newest eight of each group with a "Show more" line for the rest, and offers Needs you, Working and All choices at the top.

### Fixes

- A finished thread that another thread started reads Done on its own row and hover too, matching the line that gathers such threads; your own idle threads still read Idle.

## Maintenance review

Maintenance review (2026-12-24): App only, two of the owner's eight sub-thread list extras. `limitStartedThreads` (`folders-view/model/rows.ts`) runs after `foldFinishedHelpers` and adds two list-only row kinds, `filter` and `more`; a thread kept back takes the threads under it along, and the done threads shown under their line count as one more group. `isTreeRow` now tells the drop index which rows are the tree's. The owner's choices live in the thread fold store beside `finishedShown`, for this run of the app only, as the coordinator agreed. `started-thread-lines.tsx` draws both lines with the finished line's inset and hover fill and no borders. Behind the standard-theme check; the docked Strata themes are unchanged. Known limit: a thread opened from elsewhere while it is behind a "Show more" line or outside the chosen filter is not revealed in the list. `threadRowStateWord` (`utils/sidebar-agent-state.ts`) is the one stated exception to a word per state: the thread line reads it, and `rowForStarted` marks the rows it applies to, on the standard themes only. One model case added to the existing rows tests. Extended the "Threads nest under the thread that started them" inventory entry. Not checked in a browser at the time of writing. README overview and onboarding are unchanged.
