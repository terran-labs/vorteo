### Fixes

- A Stop now lasts exactly as long as it should. Pressing Stop while a goal is still being resumed no longer loses the Stop, and a message that joins a turn the agent's program started by itself now ends it, so the thread gets its automatic wakes again.

## Maintenance review

Scope: how `agent-manager.ts` ends the stored manual Stop. Each Stop has its own marker, and a goal resume or a joined message ends only the Stop that was in force when it began. The Host's own restart notice joins a turn by another path and does not end a Stop. Whether a stopped thread continues after a restart is unchanged. No wire or stored-data change. Tests: two existing cases extended, the goal and restart recovery case and the one where a message joins a turn the provider started. Reverting this commit brings back both gaps. The inventory entries and the lifecycle guide now say next message instead of next turn; the README overview is unaffected.
