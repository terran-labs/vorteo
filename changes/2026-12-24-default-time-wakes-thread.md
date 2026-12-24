### Features

- When a question's default time passes without your answer, the Host now tells the thread that asked, once, that it may go ahead with its recommended default. The question stays open so you can still override it. A thread that is paused, in error or out of usage is not started; it gets the message when it can run again.

## Maintenance review

Scope: a 30-second scan (`questions/default-time.ts`), two optional question timestamps with their capability, one queue method, an optional queue check that drops a message whose question has closed, and one sentence of question guidance. The scan reuses the admission rules of blocked-task reviews and adds goal, sign-in and paused Factory checks. The Host never answers a question or applies its default. Tests: one wake across a restart and none after an answer, a failed and a usage-limited thread left alone, and the marks after a question update. Reverting this one commit stops the wakes; the extra timestamps are then ignored. The app does not show the new timestamps yet. The inventory gains an entry and the protocol compatibility guide is updated; the README overview is unaffected.
