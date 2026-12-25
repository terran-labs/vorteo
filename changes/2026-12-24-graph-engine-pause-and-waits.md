### Maintenance

- Pausing a graph run no longer counts toward the time limit of a step that waits for a time or for something on GitHub. A paused run also lets other runs go before it for a profile or thread that one step at a time may use, and a reminder to an existing thread is held back until the run goes on. Graph runs stay off unless a Host turns them on.

## Maintenance review

The "Graph engine, first step" inventory entry says what a pause means for waits and for steps that take turns. How long a run was paused is read from its record, so nothing new is stored and a daemon restart changes nothing. No format, wire message or setting changed. Not tried on an installed daemon. README is unchanged because the feature stays off unless a Host turns it on.
