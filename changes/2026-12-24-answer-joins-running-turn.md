### Improvements

- An answer to a question now reaches a Claude thread that is in the middle of a turn straight away, without stopping or replacing the turn. The answer counts as delivered only once Claude reports that the model has started reading it. If the turn is stopped first and Claude gives the answer back unread, the answer returns to the queue and goes out at the next turn, so it is never lost.
- This applies to Claude threads that run directly on the Host. With every other provider, and with hosted sessions, an answer waits for the turn to end as before.
- An answer never overtakes a message queued before it: with anything queued ahead, the answer waits its turn as before.
- While an answer is waiting for Claude's report, Send now on another queued message is refused. Stop releases the answer back to the queue.
- A message whose delivery could not be confirmed is now checked again 15 minutes after it was sent, even when nothing else happens in the thread, so the Retry or Discard choice appears without waiting for other activity.

### Fixes

- The check that confirms an unconfirmed message now reads the saved transcript for threads that are still open. Before, an open Claude thread could report an empty history, and a message that had arrived was shown as not delivered.
- A thread whose only queued item was already handed to its running turn now gets its continuation message after an installation restart.

## Maintenance review

Scope: this reverses, for Claude only, the rule from 17 December (`dbb2b4fc6`) that an answer always waits for the turn to end. The existing test of that rule in `agent-manager.test.ts` is unchanged and still holds for sessions that do not report.

- New internal stream event `steer_settled` (`clientMessageId`, outcome `started` or `withdrawn`) in `agent-sdk-types.ts`, sent only for a steer that asked with `reportSettlement` on a session that declares `reportsSteerSettlement`. The Claude adapter derives it from `command_lifecycle` frames (`started` or `completed` means started; `cancelled` means withdrawn) and from a successful `cancelAsyncMessage` on interrupt. A message Claude had not read when its turn ended is neither: Claude opens its next turn with it and reports `started` then. A session that ends first sends nothing. The manager delivers the event to `onSteerSettled` listeners and the queue as it arrives, ahead of the turn's own events, and never sends it to clients. The hosted session event schema accepts it; no hosted session sends it, and the hosted session wrapper does not declare the flag, so hosted threads never join.
- `AgentManager.canJoinQueuedAnswer` and `joinQueuedAnswer` replace the earlier use of `steerOrReplaceActiveTurn`. A session with `ambiguousSteerAcknowledgement` (Pi, OMP, plugin providers) never qualifies. Quota pause, an import hold, a prompt that does not fit, a Factory Delivery turn, a restart hold and a changed turn are all refused before the provider is asked and leave the item queued. The queue's admission guard is checked again right before the provider call.
- Queue worker: a claim is released when a pause, restart hold, profile switch or edit begins after it; a handed-over item stays `dispatching` until `steerSettled`. `withdrawn` requeues in place (`requeueWithdrawn`). There is no timer on a claim while its turn runs. When no turn has been running for five seconds and no report came, the attempt becomes uncertain; a later report still settles it. A Host restart turns a claimed item uncertain through the existing recovery.
- While a turn is running, history reads for one unconfirmed attempt are at least 30 seconds apart, because the transcript read can be long and nothing can be delivered then. An idle thread is checked at every wake, as before.
- Restart and hosted-session continuations count only items with status `queued`.

Tests: the Claude interrupt regression cases now assert the report for withdrawn, kept, read and cancelled steers on a scripted Claude stream; `delivery.test.ts` covers refusal, a pause after the claim, withdrawal, delivery on `started`, no report, a late report and a failure after the provider was asked; `agent-manager.test.ts` runs the real manager, queue and question paths with a session that reports.

Not proven: that the real Claude runtime always sends a `command_lifecycle` frame for a steered message. Only scripted streams were used. If it sends none, the answer is marked unconfirmed when the turn ends and the transcript check decides. Known limits: only one answer is in hand-over at a time, so a second answer given meanwhile waits for the next turn; on a thread held after import, an answer taken back by Stop may be refused at its second delivery and then needs the owner to send it again (read from the code, not tested); a withdrawn answer may show twice in the timeline, once per hand-over (not tested).
