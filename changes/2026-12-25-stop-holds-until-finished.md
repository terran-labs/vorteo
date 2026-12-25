### Fixes

- A Stop also holds when the agent starts a turn by itself while the Stop is still finishing and a message joins that turn. Before, that rare combination cancelled the turn and forgot the Stop.

## Maintenance review

Scope: how `agent-manager.ts` decides whether a message that joins a running turn ends an earlier Stop. A Stop now carries whether it has finished instead of the turn it was ending, because it cancels every turn that runs until then. A Stop whose cancel the provider refuses counts as finished, so a later message that joins the surviving turn ends it if the provider started that turn by itself. The tail of `cancelCurrentRun` moved into two private methods without changing its steps. README overview and onboarding are unchanged.
