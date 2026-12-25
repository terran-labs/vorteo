### Maintenance

- A graph run no longer reminds a thread that somebody stopped after a daemon restart, or because something else about the thread changed, such as marking it unread. It stays at rest until its next message. Graph runs stay off unless a Host turns them on.

## Maintenance review

Main now keeps a manual Stop with every thread and marks a re-sent thread state that is no change of its lifecycle. The graph engine reads both, which removes a limit from its guide, and one existing test covers them. The "Graph engine, first step" inventory entry says so. No format, wire message or setting changed. Not tried on an installed daemon. README is unchanged because the feature stays off unless a Host turns it on.
