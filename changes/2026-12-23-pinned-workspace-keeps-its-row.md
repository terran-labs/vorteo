### Improvements

- A pinned workspace stays in Pinned when you pin a thread inside it. The thread stands below it, or under its folder when it has one.
- Pinned rows no longer redraw when another thread in the same workspace starts or stops.
- New > Folder above the folder list always opens the folder list's own dialog, and is left out in the Demo, where nothing answers it.
- A screen reader hears which pin each unpin button removes, and the Tab key skips the small place headings, which open nothing.

## Maintenance review

Follows up on the folder sidebar's Pinned section. The card no longer leaves out a pinned workspace that holds a pinned thread; a thread outside every folder is grouped under that workspace. A pinned thread is compared by the two workspace texts its place shows, not by the whole workspace entry. The header's New uses the folder list's request and asks whether a dialog host is drawn. A browser test covers the New menu with and without a dialog host. No protocol, daemon or stored-data change. The Folder sidebar header and Pinned threads entries of the inventory describe it. README unaffected: it does not describe pins.
