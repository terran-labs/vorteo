### Fixes

- A thread that gets a longer name while its row is on screen fades at the edge again instead of being cut off.

## Maintenance review

Scope: `packages/app/src/components/ui/fading-single-line-text.tsx`. Since names are measured together, only a change of size measured one again. A title whose box fills its place keeps its size when the name changes, so it is now observed anew for every new name. The measurement stays in the shared batch before the frame is painted. The browser test covers such a title.

No inventory entry is affected. README overview and onboarding are unchanged.
