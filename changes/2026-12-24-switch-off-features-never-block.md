### Fixes

- Moving a thread to another account no longer stops on a feature that is off, empty or missing. A feature that is on and that the new account does not offer is turned off, listed in the result and noted in the thread's journal; ask for strict preservation to refuse instead. Refusals now say what to do next.
- Switching a thread with attached Nodes to a saved profile is no longer refused with "ceiling:undecided", and the thread keeps its Computer Use setting.
- Clearing a feature through `update_agent` (a `null` value) removes the thread's stored value. Clearing Computer Use used to store "off" instead.

## Maintenance review

Issue 1172. The owner's rule: a feature that is false, null or absent never blocks a switch. PR 1171 special-cased a boolean `computer_use`; this change makes the rule general for a move within one provider family.

- `reconcileAccountMoveFeatures` (agent-manager.ts) fits the thread's feature values to the target before they are checked, called from `applyProfileSwitchPreservation` (create-agent/create.ts). It writes the fitted values back onto the command's own settings object, because `prepareProfileSwitch` rechecks the target against those settings by deep equality. The dropped features ride on that object as `droppedFeatures` and the command puts them in the result and the journal.
- `validateProfileSwitchFeatures` and `assertSupportedFeatureValues` skip any value that is off or empty. The `keptModel` exception is gone: it is the general rule now. Both refusals name the ways out.
- `effectiveSwitchSettings` (profile-switch/command.ts) drops an empty value where it used to refuse with `unknown-setting`.
- `computer_use` joins the access table (access-ceiling/levels.ts) as owner-only when on, matching `OWNER_ONLY_FEATURE_IDS` in the agent tools. Without an entry every thread with Nodes was unmapped: a saved-profile switch dropped the value, the drop could not be judged a narrowing, and a thread with the owner's browser on was refused with no reason beyond `ceiling:undecided`. `resolveSameFamilyProfileSwitchFeatures` now carries the thread's Computer Use value, so a saved profile no longer removes it.
- `setAgentFeature` treats null as clear (`clearAgentFeature`). A provider toggle that is on is switched off first.
- Wire: optional `strictFeatures` on the switch request and optional `droppedFeatures` on its result. An older daemon strips the first and refuses anyway, so no capability gate. The CLI has no flag for it yet.

Not changed: the cross-provider rescue mapping keeps its fail-closed feature guards, and the named-profile rule that refuses a feature outside the access table that neither side sets. A switch never turns a feature on, so nothing here can raise a thread's access.

Tests in profile-switch/switch.test.ts: the table that asserted refusal for off, on and empty values now asserts the move; strict refusal without mutation; a batch selected by workspace and source account; a saved-profile switch that keeps Computer Use. The usage hold and worker reopen defects are filed as issue 1173. README is unchanged.
