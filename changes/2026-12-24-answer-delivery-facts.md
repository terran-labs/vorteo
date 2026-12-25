### Improvements

- The Host now tells the app where a saved answer is waiting while it is in its thread's queue: for the thread's next turn, or held because the queue is paused, a message at the front failed or is unconfirmed, a usage limit applies, or the last turn failed. An app that supports it also gets this for threads it has not opened. The app does not show it yet.

## Maintenance review

Scope: an optional `answerDelivery` field on questions, the `agentQuestionDelivery` feature flag and the `waiting_question_answers` client capability in the protocol; `withAnswerDelivery` in the question model; its call where the session decorates thread payloads; the listing projection and its three call sites for live updates; and a cached view of each queue's answers in the queue service. The field is computed when a payload is sent and is never stored. Its `state` and `reason` are open strings.

After an independent read: the state comes from the queue itself, so an answer that was deleted, discarded or sits on an archived thread claims no delivery; a failed or unconfirmed message at the front is reported as the hold it is; a usage limit is not reported as a failed turn; an answer being sent past a pause is not reported as paused. Listings carry waiting answers only to clients that promise to drop them afterwards, because an app without that rule goes on showing a delivered answer as waiting. The matching app change must ship with this one, since the shared client declares the capability.

Tests: the listing projection test covers each hold, and one session test covers the queue's signal reaching a client, including a pause that changes no count. Known limits: an answer a usage limit returned to the queue was already marked delivered, so it carries no field; an unloaded thread reports its stored status, so a hold that exists only in memory is not reported for it.
