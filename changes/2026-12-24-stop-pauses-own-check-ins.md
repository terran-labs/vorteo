### Improvements

- Stopping a thread now also pauses the repeating check-ins it set for itself. They continue once the Stop ends, usually with your next message, and the missed ones arrive as one. Schedules that start new threads, and schedules you set on a thread, keep running.

## Maintenance review

Scope: admission of due schedules (`schedule/service.ts`), one read-only question to the agent manager about a stored Stop, and an optional `createdByAgentId` on stored schedules. The owner decided this on 2026-12-24. A held check-in reuses the existing hold for usage limits and the account order, so it opens no run, survives a restart and is not counted by the blocked-work review as a coming wake. `vorteo heartbeat create` now sends the existing `self` target, which every Host with that request accepts, so the Host can tell the thread set it. Check-ins stored before this version carry no creator and keep running as before until the thread sets them again. Setting a check-in again under the same name now clears an old hold, as other edits do. A Stop that lands in the short moment between the check and the start of a due check-in does not hold that one; a second check there would also refuse Run now. The app does not show the hold yet. README overview and onboarding are unchanged.
