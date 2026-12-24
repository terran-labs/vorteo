### Fixed

- Graph runs, which stay off unless `daemon.graphRuns` is set: a run you stopped no longer starts work after a daemon restart, a thread is never stopped a second time, a question that could not be asked is asked again, and a check command's output is cut off at about 100 MB.
- A graph run now needs the exact graph version, works only inside the starting thread's directory, and may include command steps only when that thread already runs any command without asking.

### Maintenance

- An answer to a question a graph run asked must name one of its choices, and the thread that started the run is told the run is acting on the answer. Other questions are unchanged.

## Maintenance review

Two independent reviews of the graph engine's first step found about twenty faults that matter once the setting is on, and none that change behavior with it off beyond the two already recorded: the reserved labels and the unused question listener. The worker-limit refusal is back to a plain error. The "Graph engine, first step" inventory entry is unchanged in scope; the guide now lists the rules a run follows, what a restart does, and the gaps that remain, including that a thread somebody stopped can be reminded after a restart. README is unchanged because the feature is off and unproven.
