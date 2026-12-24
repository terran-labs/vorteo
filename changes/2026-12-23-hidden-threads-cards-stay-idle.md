### Fixes

- The Threads card of a thread you are not looking at no longer rebuilds its list on every update, and a change to one thread redraws only that thread's row.

## Maintenance review

Scope: `packages/app/src/subagents` (`select.ts` keeps unchanged row objects and holds the rows while off screen; `track.tsx` memoizes the row). Rows, order, counts and open or folded state are unchanged. One test covers the row identity and catching up on return.

No inventory entry is affected. README overview and onboarding are unchanged.
