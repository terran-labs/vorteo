### Fixes

- No visible change: three tests follow how the sidebar now reads the window's width and measures its names.

## Maintenance review

Scope: tests only, under `packages/app/src/components`. `ui/switch.test.tsx` and `sidebar/project-rail-preview.test.tsx` replace how the app reads the window's width. The compact check now reads it through one shared listener, which their stand-ins did not cover, so one failed to load and the other measured a phone. In `ui/fading-single-line-text.browser.test.tsx` the test styles leave out web-only values, so the renamed thread's long name wrapped and was never too wide; the case now sets the single line itself. What the tests expect is unchanged.

No inventory entry is affected. README overview and onboarding are unchanged.
