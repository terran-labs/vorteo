### Fixes

- A thread that was only opened, for example to read it, gives up its provider process after 30 idle minutes again. The new check for background work asked every idle thread's provider, and Claude and Codex answer "not safe to stop" before their first turn, so such threads would have kept a process until the next restart.
- **Find questions typed in a reply** stays off until you switch it on in Settings, Host & Updates, under Threads, as chosen on December 20. The switch is new and is stored across restarts.

## Maintenance review

Review follow-ups to pull request #1164 (`mega/nothing-gets-lost`).

Idle release: `AgentManager` records, per local session, whether its provider process was given work on this load: a `run`, `startTurn`, `steerActiveTurn` or `tryHandleOutOfBand` call, seen by the counting view in `provider-runtime-uses.ts`, which now passes the name of a method called on the session itself, or a `turn_started` event for a turn the provider began by itself. Only such a session is asked `canStopRuntime()`. The session host has applied the same rule since durable sessions (`session-host/agent-session-port.ts`). The other keeps are unchanged: a running background row or child, a busy queue, a provider that is settling, and any call on the session since the release began. Remaining limit: a Claude session that ran a turn and whose CLI then restarted without a new turn, or a Claude Code release older than 2.1.292 that never sent a task roster, still answers no and keeps its process. One two-sided case is added to `agent-manager.test.ts` (only opened: released unasked; ran a turn: asked and kept); the pull request's stop-check cases now mark their thread as having run a turn.

Typed questions: `readQuestionExtractionFile` answers off for a missing or unreadable file and the extractor runs only for `enabled: true`, which restores the opt-in default of `a3a1430bc2`. The switch, its patch field and `question-extraction.json` are kept. The hints in nine languages, the settings catalog, the compatibility note, the inventory entry and the two change notes of the pull request say off by default. Nothing else is written to disk, so an earlier version starts on the same data. README unaffected.
