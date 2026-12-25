### Maintenance

- With graph runs switched on, stopping a step ends at once while its thread's session is being reopened, even when the provider never finishes that.

## Maintenance review

Scope: `deliver` in `runs/daemon/thread-host.ts` stops waiting once its signal aborts. That covers loading the thread, a plugin reload and the reopening of a stale session. What is left of the delivery starts no turn, because `AgentManager` checks the same signal where it reserves the turn. It follows an independent read of Pause and Resume. The inventory's maintenance review is updated. No stored format, setting or message shape changed. README overview and onboarding are unchanged.
