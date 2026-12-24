### Fixes

- A Project in the sidebar shows its Focus button (») again without pointing at it, set apart by a thin line. In the docked themes.

## Maintenance review

`FolderControls` in `folder-row.tsx` asks `useSidebarRowFocus` for the button as if the pointer were on the row when the folder is a Project's own, and draws it last with the line a Project's row had. The Focus rules and the button are unchanged. No test is added: the pictures show it. The inventory has a Folder sidebar Focus at rest entry. README unaffected.
