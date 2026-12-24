### Fixes

- A Factory role or stage that still names a deleted profile now picks its account from the profile that took it over, also when that profile is on another provider. Before, the launch was refused as belonging to another account.
- The Host refuses to delete the last remaining agent profile; until now only the interface prevented it.

## Maintenance review

`profileProvider` in `packages/server/src/server/system-project/launch-selection.ts` resolves an earlier id through the profile list before parsing a provider out of the id. The daemon's stored settings never hold the list, so `admission.ts` keeps the list the last admission carried in memory (`lastAdmittedProfileLibrary`, never written to disk) and `profileProvider` falls back to it. Until this daemon's first admission after a start the old parsing still applies; the refused launch itself performs an admission, so the next Factory tick resolves. Same-provider replacements were never affected. `planDeletion` now refuses the last profile. One case each in `launch-selection.test.ts` and the coordinator list test. No wire change. Inventory: the profile editor entry notes both. README is unchanged.
