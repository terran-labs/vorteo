### Fixes

- The Projects page no longer reads its loading row style before your saved theme has loaded.

## Maintenance review

Maintenance review (2026-12-23): `projects-screen.tsx` built its skeleton row style at module scope, which the Unistyles module-scope guard forbids; it is now memoised inside the component. The Profiles browser test that deleted the only profile now asserts that its Delete control is disabled and nothing is saved, matching the rule that the last profile cannot be deleted. Both failed in CI's app tests on the batch before this change; everything else in that run passed. No protocol, daemon or storage change. README is unchanged.
