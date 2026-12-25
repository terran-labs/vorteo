### Features

- A step of a graph run can wait for a time, a pull request to be merged or closed, a workflow run or named checks on GitHub. The wait carries on after a daemon restart. Graph runs stay off unless a Host turns them on.

### Maintenance

- A graph with a command that changes something outside is refused when a run starts, with the reason: only the owner may allow one, and nothing asks for that yet.

## Maintenance review

The "Graph engine, first step" inventory entry names waits and says why change commands are refused. Retries of a command step were already honoured by the engine core and are now in the guide. Waits read GitHub through Factory's existing `gh` client. A wait writes one file in its step's directory; the format of a run's record is unchanged. The save checks refuse a wait whose target cannot be looked up; graphs saved earlier still load. Not tried: real GitHub and an installed daemon. README is unchanged because the feature stays off unless a Host turns it on.
