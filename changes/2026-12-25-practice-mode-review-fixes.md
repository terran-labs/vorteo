### Fixes

- Turning practice mode on never replaces a flow that somebody else chose in the meantime. The section then shows how the project stands now and asks you to decide again.
- A double press on a practice mode switch sends one change.
- The starter flow "Factory: one issue" now has every step Factory takes, so practice mode accepts it. Its task board shows the six steps Factory reports on.

## Maintenance review

Fixes from the independent review of the practice mode screen, and the starter flow it needs. A change is held from the press until the Host has answered, is dropped when the project's flow or the newest version is no longer the one shown, and carries `expected`, the flow the page showed, so that the Host can refuse too. Views of one page now share one follower of `graph.changed` and of other tabs, by the helper that the followers of graph runs use as well, and the section takes the newest version from its page and reads nothing about the flow itself. The starter is compared with the Host's `ONE_ISSUE_GRAPH` in a test. A copy of the starter that was saved or edited before stays as it is, and practice mode says why it cannot be used. Tests cover answers that come too late, double presses, the Host's "changed" answer and the number of reads after one change. The graph engine guide and the "Graph engine, first step" inventory entry are updated. README is unchanged because flows are not announced there yet.
