### Improvements

- In Strata, pointing at a thread in the folder sidebar opens the hover card with its whole title, state, folder, branch and path, as it does in the other themes. A thread line drawn with a mark names its whole title on hover too.

## Maintenance review

`list/folder-thread-line.tsx`: the docked line goes through the same `ThreadHoverCard` as the floating one, so there is one card and one description of the thread. The pinned mark on the card comes from the drawn row, so no row reads the session store for it. The card closes when the row is dragged or its right-click menu opens; only that row redraws for it. A closed card mounts nothing. Thread lines in floating frames, and lines that show their word, keep their tooltip. Phones show no hover card, as before. The browser test sets the docked frame on the stand-in theme the tests share, sets it back, and mounts the layer the app draws hover cards into. The Folder sidebar thread line and Thread rows entries of the inventory say so. README unaffected.
