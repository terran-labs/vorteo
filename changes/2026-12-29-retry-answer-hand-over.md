### Fixes

- An answer given while Claude is compacting its conversation, or while an earlier answer is still being handed over, now joins the running turn as soon as it can. Before, the hand-over was tried only once, so such an answer waited for the whole turn to end, sometimes more than ten minutes.

## Maintenance review

Scope: `joinWaitingAnswer` in the queue's delivery worker and service, called when a handed-over answer is taken and when the manager sees a completed compaction; and the Claude adapter's steer refusal, which now ends when Claude reports the compaction finished instead of when its summary message arrives. Only an answer at the front of the queue is tried again. Pauses, restart holds, profile switches, edits and quota holds refuse it as they refuse a first hand-over. An answer Claude gave back unread is not tried again in the same turn, because that happens on Stop and on close. A session that is closing now refuses every steer, since the close has already listed the messages it takes back.

Seen on a real Host: two answers waited 11 and 14 minutes, one behind a compaction and one behind another answer. Tests: the existing hand-over cases in `delivery.test.ts` and `agent-manager.test.ts` are extended, and one case in the Claude interrupt regression file covers a steer during and right after a compaction. The hand-over case waits for a report that can arrive before the hand-over call returns. Not proven with real Claude: that it takes a message sent between the end of a compaction and its summary message. Known limit: a compaction that fails without reporting its end leaves the answer waiting for the turn to end, as before. If Claude takes the first answer only by opening its next turn, the second may wait for that turn to end.
