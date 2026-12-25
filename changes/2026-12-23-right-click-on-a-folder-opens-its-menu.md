### Fixes

- A right click on a folder, a Project or a Space in the sidebar opens its menu at the mouse again. It is the same menu as its ⋮ button. On a phone a long press still lifts the row to drag it, and ⋮ opens the menu.

## Maintenance review

Scope: a folder row has one menu, drawn once. Its open state (`useFolderRowMenu` in `folder-row.tsx`) now also holds where the menu opens: at ⋮ or, after a right click, at the mouse. `MenuSurface` gains an optional `anchorRect` for this, and `takeContextMenuEvent` is the part of `ContextMenuTrigger` that reads the mouse position, now shared. The menu's content is still made at its first opening, so a closed row carries nothing new but one event handler. The row answers only a right click on itself: its open menu and sheets are portals below it, and their right clicks reach it too. The folder's preview card closes while the menu is open, since the mouse still stands on the row.

Tests: one browser case opens a Space's folder menu by a right click, waits until it is measured and stands at the mouse, checks that a held finger opens nothing, and that a right click beside the open menu closes it. Every changed component still compiles under the React Compiler.

README overview and onboarding are unchanged.
