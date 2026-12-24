### Improvements

- In themes with a docked frame, a pinned thread that starts or stops redraws only its own place in Pinned, so the sidebar has less to do with many pins.

## Maintenance review

The places were built anew on each change, so one thread's new state redrew every folder and workspace row. They now go through the folder sidebar's own keeper of unchanged items, as pinned threads already did, and a place whose item is unchanged is skipped. No inventory entry changes: a pinned thread was already meant to redraw alone. The existing test of redraws covers a message that changes nothing; no test counts the rows of another place. README unaffected.
