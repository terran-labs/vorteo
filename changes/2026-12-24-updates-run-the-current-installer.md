### Fixes

- Updates approved in Vorteo now run the installer of the release you are on. Before, they could run a copy that was weeks old, which skipped newer steps such as refreshing the preview service.

## Maintenance review

Interface upgrades and the installer engine (#1213). `launchHostBuild`, `launchDirectHostRelease` and the check for `--build-only` started `scripts/installer/main.mjs` from `deployment.sourceDirectory`. The upgrade only fetches into that folder, so its engine stayed at the last checkout. They now use the coordinator's own release, else the installed Host release, as adoption and the Dev release tool already did, and the source folder only when neither has an engine. The restore test gives both folders an engine and expects the release's to run. A running coordinator starts its next upgrade the old way; the change takes effect on the one after. README is unchanged.
