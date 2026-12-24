### Fixes

- Opening the page builds the sidebar's list once. It was built a second time when the short fade from the loading placeholder ended.

## Maintenance review

`sidebar-skeleton-reveal.tsx` keeps one structure during and after the fade, so React keeps the list instead of building it again. The fade looks the same, and themes without it and reduced motion still switch at once. The existing browser test now checks that the content stays the same element. No inventory entry describes the fade's structure. README unaffected.
