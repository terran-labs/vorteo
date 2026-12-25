### Maintenance

- The owner's own app can now ask the daemon which Factory projects practice with a graph and how that went, and turn practice mode on or off without a restart. No screen shows it yet.

## Maintenance review

Seventh step of practice mode. `graph.practice.get.request` answers with every project of Lean Factory on the Host and the report of those that practice with the graph asked about. `graph.practice.set.request` turns practice mode on or off for one project and refuses every other mode. `graph.practice.changed` tells that something changed. All three are gated by the new `features.graphPractice` and, like saved graphs, are for the owner's own app only. The repository comes from Factory's own record of the project and never from the app. The daemon now writes the file of graph bindings, one change after another, and leaves a file it cannot read as it is. The observer is attached to every project of Lean Factory while the graph engine is on, and copies nothing until practice mode is on. Tests cover turning it on and off while Factory works, the refusals, the file, the owner check and words an app does not know. The "Graph engine, first step" inventory entry, the graph engine guide and the protocol compatibility guide are updated. README is unchanged because no screen shows it.
