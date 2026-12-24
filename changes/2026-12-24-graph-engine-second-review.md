### Fixed

- Graph runs, which stay off unless `daemon.graphRuns` is set: a step can no longer begin after its run was stopped, two recoveries of one run make one start and one stop, a finish waits for its step's start to be written down, and waiting for room ends on time even when a message is still on its way.
- A graph with a command step is refused when tools are taken away on the starting thread's account or on the provider that account is made from, and when the account settings cannot be read.
- A graph run that failed and was made good is tried again from the shortest wait the next time it fails, and a stop that failed after a step ran out of time is made again.

## Maintenance review

A second independent review of the graph engine's first step found six faults that matter once the setting is on and none with it off. All six are fixed here, with the run's directory now kept as the path the disk gave, and the test that raced a write under load made to wait for it. The "Graph engine, first step" inventory entry is unchanged in scope. No stored format, wire message or setting changed. Not checked by a second model yet, not installed, and no run has used a real thread. README is unchanged because the feature is off and unproven.
