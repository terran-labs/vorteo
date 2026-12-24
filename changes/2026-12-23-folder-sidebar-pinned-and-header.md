### Improvements

- In themes with a docked frame, such as Strata, the folder sidebar has a header with one-press buttons: show or hide Pinned, newest first or recent activity, folders or status, and New.
- There, Pinned stands above the folder list again and shows pinned threads, folders and workspaces wherever they are filed. The grip under it makes it taller or shorter, as in the other sections.
- There, the status view starts without Pinned. Each view remembers on the device whether you show it.

## Maintenance review

A header row and the existing Pinned card at the top of a docked frame's folder list. Such a theme left the card out and only the older list drew pins, so the folder list showed them nowhere. The card keeps the grip every section has and draws a rule under itself. The top New button moves from the folder list into the header, uses the folder list's request and offers a folder only where a dialog host is drawn, so not in the Demo. Floating themes and a sidebar without folders are unchanged. App only: no protocol, daemon or stored-data change except one new device preference. The browser tests' stand-in for the style library takes a theme update, so a test can draw a docked frame. The Folder sidebar header entry of the inventory describes it. README unaffected: it does not describe the sidebar's header or pins.
