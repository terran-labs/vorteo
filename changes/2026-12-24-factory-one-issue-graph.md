### Maintenance

- Factory's path for one issue now exists as a saved graph. It can be saved and read on a Host with graph runs on, and starting it is refused, because nothing can do its action steps yet.

## Maintenance review

First step of practice mode, in which Lean Factory's real issues will be followed through a graph without changing anything. `factory/lean/practice/one-issue.ts` holds the graph `factory-one-issue` and the six action names it uses, and `bootstrap.ts` hands those names to the engine. A graph that names one of them, such as "merge", used to be refused when saved and is now refused when a run is started. No run could use one before and none can now. Factory does not read or use the graph. The "Graph engine, first step" inventory entry and the graph engine guide are updated. No wire message, setting or stored format changes. README is unchanged because the feature is off and unproven.
