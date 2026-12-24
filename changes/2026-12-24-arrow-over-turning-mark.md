### Fixes

- Resting the pointer on a thread with threads under it no longer keeps the page busy while threads work or wait.

## Maintenance review

App only, one style. Since threads nest in the folder sidebar, pointing at such a row swaps its status mark for the fold arrow, and the mark was set to `display: none`. A turning mark then loses its place on the browser's compositor, and Chromium styles every moving mark on the page for each frame. `leading-slot.tsx` now makes the mark invisible and lays the arrow over it in the same slot, so nothing moves and the arrow shows as before. Project, folder and helper rows share the slot. A Demo test points at a nested thread and checks that its mark stays rendered. Inventory and README unaffected: what a person sees stays the same.
