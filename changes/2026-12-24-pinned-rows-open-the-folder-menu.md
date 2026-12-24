### Improvements

- In the standard themes a right click on a pinned folder or workspace opens the same menu as its ⋮ button, with Unpin in it.

## Maintenance review

Scope: merging the folder menu's right click with the pinned rows drawn by the folder list's own rows (`folders-view/list/pinned-rows.tsx`). The row takes the right click first, so the short Unpin menu around it is off on the web where the folder's menu exists; otherwise a right click beside the open menu would open it. It stays for a Space that has no folder yet and for a long press in the native apps. The hover card closes for either menu. The docked themes' own pinned groups (`components/sidebar/pinned-rows.tsx`) are unchanged.

Tests: the pinned folder case unpins through the folder's menu; the right-click case no longer checks where the menu stands on screen; the archive lock spec answers the new question before an archive. The menu order entry of the inventory describes it. README overview and onboarding are unchanged.
