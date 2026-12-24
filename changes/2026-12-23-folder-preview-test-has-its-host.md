### Fixes

- No visible change: the tests for the folder preview now give it the place in the page where the app draws it.

## Maintenance review

`folder-rail.browser.test.tsx` only. The row's preview is drawn in the floating panel host, which the workspace screen provides and the test did not. README unaffected.
