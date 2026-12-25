### Features

- A step of a graph run can be marked "one at a time", so that only one step on the Host uses its agent profile at once. The others wait in order, also across a daemon restart. Graph runs stay off unless a Host turns them on.

## Maintenance review

The "Graph engine, first step" inventory entry names the queue. The queue is worked out from the runs' records each time and stores nothing; no format, wire message or setting changed. `get_graph_run` gained an optional count of the steps ahead. Known limit, in the guide: a step that waits for another run needing the same turn waits for ever. Not tried on an installed daemon. README is unchanged because the feature stays off unless a Host turns it on.
