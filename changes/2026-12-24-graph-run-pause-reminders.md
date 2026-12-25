### Maintenance

- With graph runs switched on, a reminder that was on its way to a step's thread when its run was paused is now given after Resume, and not during the pause.

## Maintenance review

Scope: `runs/ports/agent-step.ts` and `runs/ports/run-clock.ts`. The run clock gained `whileGoing`, a signal that aborts at Pause for work a timer already led to. Looks at a thread and the messages that follow from them use it. It follows an independent read of Pause and Resume. The ideas list corrects how Claude's running total behaves after a resume, and the graph engine guide and the inventory's maintenance review are updated. No stored format, setting or message shape changed. README overview and onboarding are unchanged.
