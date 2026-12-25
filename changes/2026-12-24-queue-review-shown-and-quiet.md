### Fixes

- A queued message the agent takes into its turn now appears in the conversation straight away, once, and in the same place after a reload.
- The Queue card says nothing about agent review while it is off. The switch moved to an options menu in the card's heading, and while review is on the card shows one short line.
- A message kept from the agent now says "Hidden from the agent until sent", in the same words as its menu, and sits closer to its own message than to the next one.
- The menu says the agent can also take a message into its current turn, and the card no longer says the agent can read ahead while the queue is paused or an account switch waits.
- An imported thread that is still held can no longer read ahead in its queue or take a message.

## Maintenance review

Review findings from Builds on the queue review branch. The provider never echoes a message it received as a tool result, so the daemon now records it in the live conversation under the identity the queue's saved record restores it with. That saved record is marked as taken mid-turn, because it shares its turn with the prompt that started the turn and would otherwise have replaced that prompt's text on reload when the prompt had not come through the queue. A history test covers the place after reload beside the turn's own prompt, and the existing Rewind test now takes a message first and checks it shows once and that file and conversation Rewind still work and include it. `queue_review` moved from the tools a held thread may use on itself to the ones it may not: taking a message starts work on it, and the queue's own check covers only the restart hold. The card test now checks the off and on states; it cannot click the menu entry because the shared menu is mocked away there. README overview is unchanged: the feature is off by default.
