### Features

- A step of a graph run can be done by a thread that already exists. The step waits in that thread's message queue and never interrupts it. Stop takes back a step the thread has not read yet, and tells the thread otherwise. Graph runs stay off unless a Host turns them on.

## Maintenance review

The "Graph engine, first step" inventory entry names steps by an existing thread. They use the durable message queue every thread has; the agent manager gained one accessor for it, and nothing about the queue changed. The record's formats already had the link and the "brief received" move, so no format, wire message or setting changed. `get_graph_run` gained an optional mark for a brief that still waits. The rules for whom a run may borrow are those of `send_agent_prompt`. Not tried on an installed daemon. README is unchanged because the feature stays off unless a Host turns it on.
