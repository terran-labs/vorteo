### Improvements

- The folder sidebar has a header with one-press buttons: show or hide Pinned, newest first or recent activity, folders or status, and New.
- In themes with a docked frame, Pinned stands above the folder list again and shows pinned threads, folders and workspaces wherever they are filed. The grip under it makes it taller or shorter, as in the other sections.
- The status view starts without Pinned. Each view remembers on the device whether you show it.

## Maintenance review

A header row and the existing Pinned card at the top of the folder sidebar's list. A docked theme left the card out and only the older list drew pins, so the folder list showed them nowhere. The card keeps the grip every section has, can draw a rule under itself, and redraws only when a pin changes. The top New button moves from the folder list into the header. A sidebar without folders is unchanged. App only: no protocol, daemon or stored-data change except one new device preference. The Folder sidebar header entry of the inventory describes it. README unaffected: it does not describe the sidebar's header or pins.
