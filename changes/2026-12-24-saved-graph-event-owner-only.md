### Maintenance

- While graph runs are switched on for a Host, only your own app hears that a saved graph got a new version. Another program on the computer that asked for the event is no longer told.

## Maintenance review

Scope: the delivery of `graph.changed` to connections that subscribe the older way, which did not ask who may hear it. It follows the fix made for `graph.run.changed`. The inventory's maintenance review is updated. No wire message, stored format or setting changed. README overview and onboarding are unchanged.
