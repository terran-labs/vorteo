### Features

- An agent can move its own thread to another account. The switch waits for the current turn to end and applies before the next message. You see it on the thread's queue and can cancel it there. Before, the request was always refused because the thread was busy making it.
- An agent switching another busy thread can ask for the same wait instead of trying again later.

## Maintenance review

Queued account switches (#1200). `switch_agent_profile` refused a caller's own thread every time, because the call itself runs inside a turn. A busy thread's own switch, or another thread's with `whenIdle`, now goes through `MessageQueueService.scheduleProfileSwitch`, the path behind Switch on next turn. The attempt is the same command as an immediate switch, so scope, policy, sign-in and usage checks run again when it applies. A turn that ended on a usage limit gets its continuation queued first, under the stop's own key, as an account order move does. The thread's settings are read when the switch applies, and a passing refusal, busy again or settings changed while it prepared, is tried up to five times. A switch an agent asked for never pauses the queue, because an unattended thread has nobody to resume it: a refusal is written to the journal, and recovery after a daemon restart drops the wait, which the new optional `switchAskedByAgent` field of the queue record marks. The owner's scheduled switches behave as before. The `queued` outcome exists only in the tool's answer; no wire format changes. README is unchanged.
