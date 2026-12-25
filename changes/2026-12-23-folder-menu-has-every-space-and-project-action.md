### Fixes

- The menu of a Space in the folder sidebar has its schedules, protection, Show setup and, in the desktop app, Open folder again. With "Show project screens" on it has Move to project too.
- The menu of a Project in the folder sidebar has its Factory actions and Remove project again and, in the desktop app, Open in new window and Open folder.

## Maintenance review

Scope: in the folder sidebar a Space or a Project has no other row, so an action missing from its folder's menu had no place there. The Space folder's menu now draws the whole `WorkspaceMenuItems`; the option `spaceActionsOnly`, which only this menu used, is gone. Move to project keeps its rule: beside the folder sidebar it is offered only with "Show project screens" on. The Project folder's menu draws the existing `ProjectMenuItems` through `useProjectFolderMenu`, without its settings, New folder and Move to folder, which the folder's menu has itself. A removal under way is kept outside the menu's surface, so closing the menu does not lose it. Rename and Pin stay the folder's own.

Tests: the menu-order cases now expect a Project's actions before Delete folder, and the right-click browser case also expects the Space's Archive.

README overview and onboarding are unchanged.
