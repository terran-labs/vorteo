### Changed

- Reordered the expanded sidebar's top navigation items to place Questions immediately under Dashboard and Graphs ahead of Schedules: Dashboard, Questions, Graphs, Schedules, Build queue, Previews, Pinned.

## Maintenance review

Updated `SidebarNavRows` in `packages/app/src/components/sidebar/sidebar-nav-rows.tsx` to render `globalQuestions` immediately after Dashboard and `SidebarGraphsPageRow` ahead of `SchedulesPageRow`, followed by Build queue, Previews, and Pinned. Docked chrome and the collapsed rail (which keeps Questions then Pinned at the top) are unchanged.
