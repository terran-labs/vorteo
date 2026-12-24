### Fixes

- The word "Lab" beside "Installation type", in the menu under the installation's name, no longer reads its colour before the saved theme has loaded.

## Maintenance review

`live-dev-identity.tsx` made this text while the file loaded, which `unistyles-module-scope.test.ts` refuses. It is a small component now, so its style is read when it is drawn. The menu looks the same. No new test: the existing one failed before and passes now. Inventory and README unaffected.
