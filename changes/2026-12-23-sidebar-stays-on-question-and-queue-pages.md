### Fixes

- The Questions page and the Build queue page keep the sidebar beside them on a computer, and its menu, gestures and keyboard shortcuts on every device.

## Maintenance review

Scope: the list of pages that keep the app chrome, moved from `packages/app/src/app/_layout.tsx` into `isAppChromePage` in `components/desktop-sidebar-layout.ts` so a test can hold it. `/questions` and `/build-queue` were missing, so opening either removed the sidebar and left no way back but the browser's own. One case in `desktop-sidebar-layout.test.ts` covers the pages the sidebar's rows open.

The inventory entry for the Open questions page already says it sits beside the sidebar. README overview and onboarding are unchanged.
