### Maintenance

- While graph runs are switched on for a Host, apps can list its runs, read one with every step, follow changes and stop a run. Only your own app can stop one. Nothing in the app uses this yet, and graph runs stay off unless the Host's configuration sets them.

## Maintenance review

Scope: a read-only view of a graph's run, worked out from its record, four new wire messages and the `graphRuns` capability that gates them. All new wire fields are optional, and older apps and daemons behave as before. One stored format grew: a Stop records who pressed it, so an older daemon reports a run stopped after this change as damaged. The graph engine inventory entry, guide and compatibility notes are updated. README overview and onboarding are unchanged.
