### Maintenance

- With graph runs switched on, a step no longer fails when its thread's session has gone stale. The session is reopened and the step gets its message, or gets it after Resume when the run was paused meanwhile.

## Maintenance review

Scope: `StartAgentRunOptions.waitForStart`, used only by `runs/daemon/thread-host.ts`. It keeps the caller waiting for the first event of the turn, so a stale session is reopened by `startAgentRun` itself and not in the background. `startSignal` is now also removed before a session checks whether a prompt fits. It follows an independent read of Pause and Resume. The inventory's maintenance review is updated; the graph engine guide already describes the behavior. No stored format, setting or message shape changed. README overview and onboarding are unchanged.
