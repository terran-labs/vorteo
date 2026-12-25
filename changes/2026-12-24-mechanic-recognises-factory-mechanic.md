### Fixes

- A Host whose Mechanic was created by Factory no longer risks a second Mechanic. When the Host has no record of its own Mechanic, it now records the one Factory created instead of starting another with a first review and a daily review.

## Maintenance review

Scope: `ensureOptimizerAgent` and `ensureSchedule` in `system-project/optimizer-agent.ts`, following what `builds-agent.ts` already does for Builds. With no `optimizer` entry in `system/state.json` and no agent carrying the system label, the step now looks for an unarchived agent labelled as the System project's `factory-mechanic` and records it. While Factory is on for that project, shown by its stamp on any of the project's live workspaces, it creates no daily review for a Mechanic that carries only Factory's label: Factory reviews it hourly and pauses a daily review only when it is turned on. The first daemon start after Factory is turned off adds the daily review. Limits: no daily review between turn-off and that start, and a leftover Factory stamp keeps it withheld. A leftover Factory stamp that no current role claims still keeps the Builds role empty; recognising it needs Factory's own state and is not part of this change. One case added to `builds-agent.test.ts`, which already holds the system agent harness. No stored-format, protocol or registry change. README overview and onboarding are unchanged.
