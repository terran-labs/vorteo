### Maintenance

- Rechecked the graph run's abort signal after the async import-hold lookup inside `BorrowedThreadHost.queueMessage()` so pausing or stopping during an unloaded thread's storage read cannot enqueue a brief or reminder. Graph runs stay off unless a Host turns them on.

## Maintenance review

Follow-up from the narrow review of `42b206c48`. Added the trailing `signal?.throwIfAborted();` check right after `await assertNotImportHeld(agentId);` in `BorrowedThreadHost.queueMessage()` (`packages/server/src/server/runs/daemon/borrowed-thread-host.ts`) so an abort arriving while `agentStorage.get()` is suspended for an unloaded thread still prevents committing the item to the queue. Added a regression test in `packages/server/src/server/runs/daemon/thread-host.test.ts`, verified failing before the fix and passing with it. No docs behavior beyond the existing pause-before-commit guarantee changed; no stored format, wire message or setting changed. Not tried on an installed daemon. README is unchanged because graph runs stay off unless a Host turns them on.
