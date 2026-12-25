### Fixes

- Deleting a queued answer from a thread's queue now reopens its question, with the answer cleared, so it can be answered again. Before, the question stayed answered but its thread never received anything, and no new answer could be queued. The deleted answer is never sent by itself.
- Only the owner's app can delete a queued answer. A tool or agent bridge that shares the Host's access is refused, because the delete clears the owner's saved answer.
- A question that a supervising thread had answered returns to the owner when its queued answer is deleted, since no reviewer is left to ask.
- Questions already stuck this way reopen when their thread next loads or the Host starts, if the queue's saved records prove the answer was plainly deleted. Archived threads are left as they are.
- A reopened question whose default time has passed, or is about to, gets at least 15 more minutes before its thread may use the default, the same as a postponed question that comes back.
- Discarding an answer whose delivery failed or could not be confirmed, or choosing Retry on it and then deleting it, never reopens the question: the thread may already have received it.

## Maintenance review

Scope: the queue store records a deleted answer (`recordRemoval`, `removed`, `removedMessage`, `clearRemovedMessage`) and the owner's retries and discards (`resolved`); the queue service reports the delete; `reopenRemovedAnswer` in `agent-manager.ts` reopens the question through `reopenUndeliveredAnswer` in the question model and `agent-storage.ts`; `session.ts` refuses the delete from anything but the owner's app. Tests: one case in `agent-manager.test.ts`, which deletes the answer while a recovery pass is about to queue it, one in `store.test.ts` (discard, files from before removals and discards were recorded, the ID held until cleared, a late delete from a second device), one in `session.test.ts` for the owner-only delete, and the reopened default time in the existing default-time case of `questions/model.test.ts`.

Order and safety, after an independent read:

- The message ID stays used from the delete until the question has been reopened and the removal cleared, so no pass on this Host or an older one can queue the deleted answer again in between. A stop between the delete and the reopen is recovered on the next delivery pass. An answer given again after the removal is kept.
- A queued answer's item revision starts at the queue's revision, which only grows. A delete or edit saved on another device for the old answer therefore never matches the new answer that reuses its ID.
- A file written before removals were recorded has no note. There the absence of a used ID counts as a delete only when a saved operation receipt matches a rebuilt plain delete of that message and none matches a retry or discard; the removal time is saved before it is reported. Queues with a long history are not searched (the bound is 500,000 candidate operations), and such a question stays answered.
- The queue checks the saved question again just before it commits an answer, and refuses one that was withdrawn meanwhile. Without that check, a delete, reopen and cleanup that all finished while the Host was still preparing the same answer would let the deleted answer be sent, and the owner's next answer would be marked delivered without being sent.
- Retry then Delete does not reopen: the message had gone to a provider once.
- A lead launch or graph run question stays answered, because its answer already took effect, and its deleted message is not sent again.

Known limits, with follow-ups: an answer returned to the queue by a usage limit was already marked delivered when the turn first took it, so deleting it does not reopen its question (the wrong mark is older than this change and undoing it touches the thread's journal); the reopened question carries a new optional `reopenedAt` (capability `agentQuestionReopen`, see the compatibility doc), but no surface shows the owner that an earlier answer was removed; reminder timers of a reopened question are restored at the next Host start, not at once. The matching interface change, which lets the app that sent the answer show the question as open again without a reload, is already in the source.
