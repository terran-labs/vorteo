### Fixes

- Keep a thread's background shell or monitor running when the thread sits idle for 30 minutes. The idle release used to close the provider process without asking, so the work ended and the thread was never told its result.

## Maintenance review

The idle release now asks before it reserves a thread whose provider runs in this worker. It keeps the thread while the live runtime reports a running background row or child, while the provider's `canStopRuntime()` says no, fails or takes longer than 10 seconds, or while the provider is settling. A provider without that check, a hosted session and a session whose host is gone are released as before. An answer belongs to the process that gave it, so every call on a local session is counted where the session is registered (`agent/provider-runtime-uses.ts`), and the release backs out if anything was called or is still running since it began. An archive counts from before its first wait. At most four checks run at once. Each reason is logged once per session.

Carried from `fix/idle-release-background-work` onto the current code: the later archive options, the guard for open questions, the archive modes for workers and the workspace teardown path keep their behaviour inside the counted archive. One intended difference: an archive requested before the release reserves the thread goes ahead, where it could be refused before. Changed instructions on a kept thread are reported as applying after its next start. Work that first appears after the reservation can still be lost.

Tests: the manager, lifecycle command, session wrapper and snapshot ownership suites are extended, and `provider-runtime-uses.test.ts` covers the counting view. Nothing new is written to disk, so an earlier version starts on the same data. README unchanged.
