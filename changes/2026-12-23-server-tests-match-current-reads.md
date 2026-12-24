### Tests

- Three server tests check what they were written for again: Node choices on a new thread, the quota reserve while usage cannot be read, and a profile change on a thread that is opening.

## Maintenance review

Tests only. `session.test.ts`: the child half of the Node test looked for a failure in the parent session's messages, so it passed without being able to see one. `agent-manager.test.ts`: a failed usage check now waits two minutes before the next one, so the reserve test moves its own clock and also checks that the thread stays held during the wait. A profile change on a closed thread reads through `readQueued`, so the opening-thread test holds that read. No inventory entry changes. README unaffected.
