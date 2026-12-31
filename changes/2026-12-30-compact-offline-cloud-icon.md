### Changed

- Replaced the full-width `Host unavailable` and `Reconnecting…` sidebar rows with a compact offline cloud icon button with an explanatory tooltip and tap-to-retry in the bottom footer beside the Vorteo version (and kept the compact icon on the collapsed desktop rail).
- Added a matching compact offline cloud icon fallback in the visible screen header whenever the sidebar is invisible (mobile portrait with the drawer closed, hidden desktop sidebar, or folded Settings sidebar), automatically hiding it whenever a sidebar surface opens so the icon never duplicates.
- Suppressed the offline cloud indicator during the initial load sequence and brief foreground reconnects so it appears immediately when the device itself is genuinely offline (`navigator.onLine === false`), after a 2.5 s grace if the host goes unreachable after the interface has loaded, or after a 12 s initial-outage limit if the app opens while the host is already unreachable.

## Maintenance review

Checked every sidebar and header consumer of `SidebarSyncNotice`, `SidebarIdentityFooter`, `CompactHeader`, `ScreenHeader`, `WorkspaceScreen`, `SettingsScreen`, and `AppContainer`, plus `packages/app/e2e/browser/sidebar-connection-notice.spec.ts`. Removed the unused full-width `SidebarReconnectingNotice` component and verified unit tests, Chromium browser tests, `oxfmt`, `oxlint`, and full monorepo `typecheck`.
