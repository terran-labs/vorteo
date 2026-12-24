### Fixes

- Sidebar rows appear faster: the saved settings are checked once, not once for every row.

## Maintenance review

Scope: `packages/app/src/hooks/use-settings/index.ts`. Every component that read the settings validated the whole stored record when it appeared. The last result is now shared until the stored settings change. Values and defaults are unchanged.

No inventory entry is affected. README overview and onboarding are unchanged.
