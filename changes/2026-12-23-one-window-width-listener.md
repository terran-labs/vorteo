### Fixes

- Folding and unfolding in a long sidebar costs less: its rows share one listener for the window's width.

## Maintenance review

Scope: `packages/app/src/appearance/interface-geometry.ts` (`useIsWindowNarrowerThan`) and `packages/app/src/constants/layout.ts` (`useIsCompactFormFactor`). Every use of the compact check added its own listener through React Native Web, about fifteen for one sidebar row, and removing one searched all of them. One listener now answers every use, and a component redraws only when the answer changes, not on every pixel of a window resize. The width where the layout turns compact, and its reading of the interface zoom, are unchanged. The existing browser tests that change the window between phone and desktop width cover it.

No inventory entry is affected. README overview and onboarding are unchanged.
