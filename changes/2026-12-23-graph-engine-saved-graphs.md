### Maintenance

- Added the store for saved graphs: a graph is checked, then saved as a new version that is never changed afterwards. Nothing calls it yet.

## Maintenance review

The "Graph engine foundations" entry under Incomplete integrations now names the saved-graph store under `$PASEO_HOME/graphs/`. Still source only with no caller, no wire change and no setting. The graph engine guide lists the store and one more undecided point, and the ideas list gained one entry. README is unchanged because nothing user-facing shipped.
