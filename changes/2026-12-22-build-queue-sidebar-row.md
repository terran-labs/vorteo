### Improvements

- The Build queue has its own row in the sidebar, right below the page rows. It shows how many builds are running and waiting on all your computers, and opens the full Build queue page.

## Maintenance review

`build-queue/sidebar-row.tsx` draws the row with the shared `SidebarSectionButton`, which gained a `selected` state for the page on screen and now takes the docked header height beside the folding sections, as the System row does too. `SidebarGlobalCards` mounts it first, so it stands above Pinned and Live previews: below Schedules in a floating frame, and in the Home panel or the footer (`homeLinks`) of a docked one, and the open sections share one header's height less while it shows. The thread card and the row share `count-summary.ts`. Nothing is stored. A new browser file covers the count, the press, closing a phone's sidebar first, and hiding; both cases fail without the row. `installation-update.browser.test.tsx` stubs the row beside the other sections. The inventory entry is added; the README overview is unaffected.
