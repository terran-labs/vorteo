### Fixed

- Graph runs, which stay off unless `daemon.graphRuns` is set: no step begins once Stop is recorded, a step that got through while its stop was being made is stopped by name, a brief taken just as the wait for room ran out no longer starts the step, and a step still to be stopped is stopped even when its run ended more than a day ago.

## Maintenance review

The reviewer's third pass confirmed five of its eight findings fixed and found two remaining orderings around Stop and one around the waiting deadline, all fixed here with a regression case for each Stop ordering. Two limits are recorded in the guide and not fixed: the command check reads account settings as they are now, not as a running session has them, and a shutdown in the middle of a stop leaves that stop to the next daemon. The "Graph engine, first step" inventory entry is unchanged in scope. No stored format, wire message or setting changed. Not installed, and no run has used a real thread. README is unchanged because the feature is off and unproven.
