### Fixes

- In the web Demo, a second tap on the open Space no longer scrolls the folder list when its row is already in view.

## Maintenance review

The Demo's virtual folder list only. `showListedRowOnPage` finds a thread's row on the page and now says null for any other row, so a Space's folder row goes by the list's own measure, as on the phone. The live web list and the phone app are unchanged. No new test: the change is a fallback between two existing answers. README unaffected.
