### Maintenance

- With graph runs switched on, a message to a step's thread no longer starts a turn when its run is paused or its step is stopped while the thread's session is being reopened.

## Maintenance review

Scope: `AgentRunOptions.startSignal`, checked where `AgentManager` reserves the turn and never given to a provider. `runs/daemon/thread-host.ts` is the only caller that sets it. A start called off this way is not logged as a failed stream. It follows an independent read of Pause and Resume. The inventory's maintenance review is updated; the graph engine guide already describes the behavior. No stored format, setting or message shape changed. README overview and onboarding are unchanged.
