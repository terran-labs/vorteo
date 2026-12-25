### Maintenance

- While graph runs are switched on for a Host, a run whose start time cannot be read counts as damaged in the statistics of its graph.

## Maintenance review

Scope: `hasReadableTimes` in `runs/view/graph-statistics.ts` also reads the time a run started. It follows the second independent read of the saved-graph requests. The graph engine guide already says that a run with an unreadable time counts as damaged. The inventory's maintenance review is updated. No stored format, setting or message shape changed. README overview and onboarding are unchanged.
