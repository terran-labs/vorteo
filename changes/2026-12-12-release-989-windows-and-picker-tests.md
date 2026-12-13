### Tests

- Make `timeline-shared-files.test.ts` build platform-native paths and `file:` URLs so it passes on Windows as well as POSIX.
- Use `realpathSync.native` in `live-dev/readiness.test.ts` so Windows expands 8.3 temp paths to match `fs.promises.realpath`.
- Explicitly skip the POSIX symlink-cutover test in `lab-self-update.test.ts` on Windows (`test.skipIf(process.platform === "win32")`), keeping full link-cutover coverage on macOS and Linux.
- Update the stale composer picker button selector in `account-profile-picker.spec.ts` to match the current `"Choose profile, current configuration:"` accessible name without altering the caption or unrelated assertions.

## Maintenance review

Test-only fixture and selector fixes; no production behavior, protocol schema, `docs/vorteo-customizations.md`, or `README.md` changes.
