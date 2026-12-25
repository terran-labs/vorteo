### Changes

- A finished helper now leaves the sidebar 24 quiet hours after the thread that started it handled its result. Reading the result no longer starts the wait. Helpers without a record of that handling stay listed.

## Maintenance review

Server only. `resultHandled` in `finished-helpers/facts.ts` now returns the stored `stopHandledByParentAt`, checked against the current starter by the shared `storedStopFacts`. It returned whether the result was read. A missing time, or a report that was only delivered, keeps the helper listed, and so does marking it unread afterwards. Every other reason to stay is unchanged. The service tests cover a starter that was never told, one still in its turn, one whose turn failed, the start of the 24 hours and new activity. This replaces the decision of 2026-12-24 that helpers without a record keep the reading rule. No wire or stored-data change. The graph engine document and the inventory describe the new rule. The README does not mention hiding, so it is unchanged.
