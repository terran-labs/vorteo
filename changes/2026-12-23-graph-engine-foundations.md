### Maintenance

- Added the foundations of the graph engine as source that nothing calls yet: the saved-graph format and its save checks, the append-only record of a run, and the function that works out what a run does next.
- Added the run driver, which writes each move before making it and makes owed effects again after a restart. It runs only under test until its ports are built.
- Added the graph engine guide and its list of ideas set aside for later.

## Maintenance review

Added a "Graph engine foundations" entry under Incomplete integrations: the code under `packages/server/src/server/runs/` is source only, has no caller, no wire change and no setting, so no running behavior changed. `docs/graph-engine.md` owns the design, the owner's decisions and the build order, and `docs/graph-engine-ideas.md` owns deferred ideas; both are in the docs index. `docs/factory-future-updates.md` is unchanged because cleanup behavior has not changed yet. README is unchanged because nothing user-facing shipped.
