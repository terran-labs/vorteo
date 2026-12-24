### Maintenance

- Added the run service for the graph engine, which puts the stores, the driver and the ports together, and a `daemon.graphRuns` setting that starts off. Nothing reads the setting yet.
- A call that finishes a step now returns once its move is saved, without waiting for the next step to start.

## Maintenance review

The "Graph engine foundations" entry under Incomplete integrations now names the run service, the port router, the thread labels and the `daemon.graphRuns` setting. Still source only: the daemon does not open the service and no tool or wire message exists. The graph engine guide gained a section on the run service, the driver's calls and the reworked lock rules. README is unchanged because nothing user-facing shipped.
