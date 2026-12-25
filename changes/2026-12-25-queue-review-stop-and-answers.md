### Fixes

- With queue review on, an agent can no longer take a waiting message in the moment after Stop is pressed. Before, that message could leave the queue with the turn that was being stopped.

## Maintenance review

Merge of the queue review branch with 26.12.2500, account switches that wait for a turn to end, and the Stop fixes. All five conflicts were additions on both sides, and both are kept. A new test takes a message while an answer is joining the same turn, checks that each arrives once and the others keep their place, and checks that pausing refuses a pickup before the paused queue is saved. The Stop button does not pause the queue, so a pickup also checks, just before it is saved, that its turn is still the running one and that no Stop is under way; the existing Stop test covers this. A waiting switch and a paused queue already refused both reading and taking. A pickup never ends a Stop.

The merged tool list was 24 tokens over its limit, so the descriptions of `queue_review` and `move_agent` are shorter and say the same.

A pickup is still recorded as received when the agent takes it. The report that confirms an answer handed to a running turn was considered instead, and is not used: it works only for a message at the front of the queue, sent as a message of its own, on providers that report it. Using it would move a taken message ahead of others whenever it came back unread. The remaining gap is a daemon or turn that stops in the moment between recording the pickup and the agent receiving it. Queue review is off by default and has not been tried with a real agent. README overview is unchanged.
