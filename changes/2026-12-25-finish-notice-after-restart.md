### Fixes

- After a Host restart or a crash, a thread is no longer reported to its sender as finished, with an earlier reply, while the sender's message still waits in that thread's queue. The sender hears once the message has been worked on. A task that ended during the restart is still reported when only another thread's message waits in the same queue.
- Known limits for a message from another thread that waits in a queue at a floor. If the receiving thread's queue is paused, the message waits until you resume the queue, even after the floor lifts. If the Host restarts and the message is then removed unsent, its sender hears nothing until that thread's next turn ends. A sender on another Host can still be told the thread finished, with its earlier reply, after the thread's Host restarts. In rare cases a report comes late, with a later reply: when a task ended during the restart and a held scheduled run, a Factory prompt, or a message from the command line waits in the same queue.

## Maintenance review

Server only. A finish watch (`finish-subscriptions/internal/observation.ts`) asks the child's queue before it reports a child that is idle, loading or stored as idle after a crash; `internal/saved-message.ts` decides which items count: the watcher's own message, and automatic items without an agent envelope, which continue the child's work. `settleAgentLoad` in `agent-loading.ts` joins a load under way and starts none. This replaces the limit named with the account order floor in 26.12.2502 about a sender told too early after a restart.
