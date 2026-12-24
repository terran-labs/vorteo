### Interface

- No change in the app. The settings search test gives its sample plugin every list a real plugin has.

## Maintenance review

Scope: `screens/settings/profiles-on-installation.browser.test.tsx`. The sample plugin lacked `filePanels`, which `file-panels/panels.ts` reads for every installed plugin, and four more lists that other parts read. A real plugin always has them. No behaviour, inventory entry or README text changes.
