### Fixes

- Upgrading a busy Host no longer fails because saving its threads takes too long. The save used to read every thread's queue twice, closed threads included; it now touches only the busy ones. With 1,500 queues and a slowed Host, it went from 75 seconds to under one.
- Cancelling an upgrade while the Host is still saving stops the save, so the Host accepts messages again instead of holding them until the save ends.
- The coordinator waits 60 seconds instead of 5 for a Host to save, hold or release its threads.

## Maintenance review

Scope: `message-queue/store.ts`, `message-queue/service.ts`, `agent-manager.ts`, `utils/cancellable-work.ts` and the coordinator's daemon adapter. The queue store keeps the restart record of each queue in memory, filled by the full read at startup and updated by every commit, so capture, release and wake no longer list the store. Threads are saved and released together instead of one after another. A cancelled release aborts a capture in progress; writes already started settle first, so nothing stays held. Queue files keep their form, so an older Host reads them after a rollback. No protocol change. The inventory entry, agent lifecycle and installation reference are updated; the README overview is unaffected.
