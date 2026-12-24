### Fixes

- Settings search finds the settings screens of plugins again, such as X search, and opens them directly.

## Maintenance review

Scope: `packages/app/src/screens/settings-screen.tsx` adds the entries `usePluginSettingsEntries` already builds for the provider cards, and `use-settings-navigation.ts` opens an entry that has a page of its own instead of scrolling. Only hosts that support plugin settings are listed.

One case through the real Settings screen covers it. The settings navigation inventory entry is updated. README overview and onboarding are unchanged.
