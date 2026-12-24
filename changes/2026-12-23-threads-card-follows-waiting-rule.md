### Fixes

- The Threads card shows the same state as the sidebar for a thread with open tasks. One with only not-started tasks reads Unfinished instead of Idle, and is not counted or cleared as finished; Archive all stopped still archives it. One with a task that waits for your answer reads Waiting instead of Needs input, with "needs your answer" as the reason.

## Maintenance review

`managedWorkerBucket` reads the thread's `taskState` as `threadRow` in `workspace-agent-activity.ts` does, so a running, failed or usage-limited thread, and one that asks for a permission, keeps its own state. `subagentRowGroup` keeps a row that reads Unfinished out of the finished group; the protocol's `workerHoldOf`, which the daemon's guard uses, is unchanged. One case is added to `track-presentation.test.ts`. The One status language entry of the inventory says so. README unaffected.
