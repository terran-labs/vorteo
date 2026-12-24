### Fixes

- A Host whose Mechanic was created by Factory no longer risks a second Mechanic. When the Host has no record of its own Mechanic, it now records the one Factory created instead of starting another with a first review and a daily review.

## Maintenance review

Scope: `ensureOptimizerAgent` and `ensureSchedule` in `system-project/optimizer-agent.ts`, following what `builds-agent.ts` already does for Builds. With no `optimizer` entry in `system/state.json` and no agent carrying the system label, the step now looks for an unarchived agent labelled as the System project's `factory-mechanic` and records it. It creates no daily review for an agent that carries only Factory's label, because Factory reviews its Mechanic hourly and pauses only a daily review it already knows. Limit: after Factory is turned off, such a Mechanic has no daily review until the owner adds one. A leftover Factory stamp that no current role claims still keeps the Builds role empty; recognising it needs Factory's own state and is not part of this change. One case added to `builds-agent.test.ts`, which already holds the system agent harness. No stored-format, protocol or registry change. README overview and onboarding are unchanged.
