### Fixes

- Opening a folder in the sidebar no longer lays the page out again for every name in it.

## Maintenance review

Scope: `packages/app/src/components/ui` (`fading-single-line-text.tsx`, new `single-line-fade.web.ts`). Each fading name measured itself and then wrote its mask as it was drawn, so the next name's measurement forced a new layout of the page. One shared resize observer now measures all new or resized names together, then writes the masks that change, before the frame is painted. When a name fades and how the fade looks are unchanged. A browser test covers the fade coming and going, and that all names are measured before one is changed.

No inventory entry is affected. README overview and onboarding are unchanged.
