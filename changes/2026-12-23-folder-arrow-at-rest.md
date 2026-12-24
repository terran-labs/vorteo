### Fixes

- Every folder that has something in it shows its arrow again without pointing at it, beside its icon, on desktop and phone. In the docked themes; in the others, a Space's folder shows it on touch.

## Maintenance review

`FolderLeading` in `folder-row.tsx` draws the arrow with a Space row's size and gap and leaves the icon in place; `SidebarLeadingSlot`, which other sidebar rows use, is unchanged. A drawn folder row says whether it has contents, so an empty folder has no arrow. No test is added: the pictures show it. The inventory has a Folder sidebar arrow at rest entry. README unaffected.
