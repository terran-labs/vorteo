### Fixes

- A Stop now lasts exactly as long as it should. Pressing Stop while a goal is still being resumed no longer loses the Stop, and a message that joins a turn the agent's program started by itself now ends it, so the thread gets its automatic wakes again.

## Maintenance review

Scope: how `agent-manager.ts` and `agent-goal.ts` end the stored manual Stop. Each Stop has its own marker with the turn it was ending. A goal resume ends only the Stop that was in force when it began, also for a goal sent with attachments. A joined message ends a Stop only when it joins a later turn that the provider started, never the turn being stopped. Messages include notices from other threads, schedules and heartbeats; the Host's own restart notice joins a turn by another path and does not end a Stop. Known limits: `/goal resume` typed in Codex does not end a Stop, and a restart during a turn that a message joined after a Stop still does not continue the thread, as before. No wire or stored-data change. Tests: two existing cases extended, the goal and restart recovery case and the one where a message joins a turn the provider started, and one goal case with attachments. Reverting these commits brings back the gaps. The inventory entries and the lifecycle guide now say next message instead of next turn; the README overview is unaffected.
