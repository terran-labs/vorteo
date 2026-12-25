### Maintenance

- While graph runs are switched on for a Host, a save of a graph that is cut short, for example by a full disk, leaves nothing behind and can be made again.
- A saved graph that cannot be read is listed as damaged, and the other graphs stay in the list.
- A graph can hold at most 200,000 characters and 64 levels of nesting. A larger one is refused with a reason.

## Maintenance review

Scope: fixes from an independent read of the saved-graph requests. `runs/graph/store.ts` publishes a version with a link from a finished file, runs saves one at a time across graphs, accepts only the newest version as the base of a save and never follows a link in place of a graph's directory. `whyGraphTooLarge` in the protocol package bounds a graph before anything recursive reads it. The save checks walk a called graph once for each chain of callers. The statistics skip a start written twice and count a run with an unreadable time as damaged. The graph engine guide and the inventory's maintenance review are updated. No stored format, setting or message shape changed. README overview and onboarding are unchanged.
