### Fixes

- With queue review on, an agent can no longer take a waiting message in the moment after Stop is pressed. Before, that message could leave the queue with the turn that was being stopped. The same holds while Send now, a usage limit or a restart interrupts the turn.
- A queued message that another client edits is no longer shown to the agent, or handed over, as the owner's words.
- An agent cannot take a queued command such as `/compact`, which only works when it is sent, or a message above 8,000 bytes. It can read the start of a long message and is told why it cannot take it. Both stay queued and are sent as usual.
- The timeline names the queue tool "Review queue", and shows the agent's reason when it asks to take a message.

## Maintenance review

Merge of the queue review branch with 26.12.2500, account switches that wait for a turn to end, and the Stop fixes. All five conflicts were additions on both sides, and both are kept. A new test takes a message while an answer is joining the same turn, checks that each arrives once and the others keep their place, and checks that pausing refuses a pickup before the paused queue is saved. The Stop button does not pause the queue, so a pickup also checks, just before it is saved, that its turn is still the running one and that no Stop is under way; the existing Stop test covers this. A waiting switch and a paused queue already refused both reading and taking. A pickup never ends a Stop.

The merged tool list was 24 tokens over its limit, so the descriptions of `queue_review` and `move_agent` are shorter and say the same.

The length limit: a provider may cut a long tool result, and the message would then count as received though the agent saw only part. The smallest limit found is Codex's 10,000 tokens for each tool result, about 40,000 bytes, read from the model list Codex saves on this Mac. Claude Code's documented limit is 25,000 tokens; OpenCode and Pi keep about 50 KB by published source and release notes; Cursor publishes none, and none was found for the others. 8,000 bytes is a fifth of the smallest, which leaves room for a result sent twice, JSON escapes and limits that are not published. No provider was run to measure this.

A pickup is still recorded as received when the agent takes it. The report that confirms an answer handed to a running turn was considered instead, and is not used: it works only for a message at the front of the queue, sent as a message of its own, on providers that report it. Using it would move a taken message ahead of others whenever it came back unread. The remaining gap is a daemon or turn that stops in the moment between recording the pickup and the agent receiving it. Queue review is off by default and has not been tried with a real agent. The branch also takes in 26.12.2501 without conflicts; that merge changes only version numbers in the server and shared packages. README overview is unchanged.
