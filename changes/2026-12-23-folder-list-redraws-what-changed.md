### Improvements

- The folder sidebar responds faster with folders open: going to another Space, opening a thread or an update to one thread redraws only the rows it changes, not the whole list.

## Maintenance review

The folder tree is worked out once for the list, the rail and the dialogs, in a provider that stands around the sidebar. Threads and rows keep their object while nothing in them changes, each row carries what it draws, and the open Space is read when New is pressed. The menus of threads and folders load what they offer when they first open. What the sidebar shows and does is the same. README unaffected: nothing it describes changes.
