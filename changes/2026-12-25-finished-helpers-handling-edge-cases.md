### Fixes

- A finished helper with a new, unhandled result stays in the sidebar when the disk refused to clear the handling of the one before.
- A helper you marked unread stays in the sidebar when the computer's clock was set back in between.

## Maintenance review

Server only. Two findings from the review of the new start of the quiet hours. `AgentStorage` keeps the cleared stop facts in memory when saving them fails, so no later snapshot writes the old ones back. Failed writes that add a fact still change nothing. Marking a thread unread now stores `markedUnread` with it, and `resultHandled` reads that instead of comparing two clocks. The field is optional, is not sent to clients and is dropped by an older daemon. Two service tests cover the failed write, also over a restart, and the clock. The inventory and the README are unchanged, since neither describes these cases.
