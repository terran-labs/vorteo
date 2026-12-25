### Fixes

- On a phone, swiping from the left edge opens the thread list from the full-screen message editor again.

## Maintenance review

Scope: the web edge swipe in `mobile-panels/gestures.ts` and the overlay registry in `keyboard/internal`. Since 2026-12-19 the swipe stops while any overlay is open, and the full-screen editor counts as one because it claims Escape. An overlay can now say that it fills its panel (`withinPanel`), and only the full-screen editor does. Menus, sheets and dialogs still block the swipe, also when they open on top of the editor. The right-edge swipe to Settings and keyboard handling are unchanged. Native phones were not affected, because their gesture never asked about overlays. App only; no wire or stored data change. README overview is unaffected.
