### Fixes

- Opening a thread that the sidebar's Focus hides ends Focus again when it is the first thread opened after a start without one, and when a workspace's name opens it. A reload still keeps Focus for the thread that was already open.

## Maintenance review

Scope: `useRevealOnOpen` and its state in the folder list. Focus was kept whenever no thread had been shown before, which also held for the first thread opened by hand and after leaving a workspace by its name. The list now notes the thread that is open when it first gets ready, once the saved tabs are read and the start page has gone on to the last workspace, and keeps Focus for that thread only. Interface only, no wire or stored-data change. The browser test covers a thread open before the list is ready, the first thread opened afterwards and one opened by a workspace's name. The inventory's Sidebar focus entry is updated. README overview and onboarding are unchanged.
