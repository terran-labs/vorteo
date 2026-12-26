### Fixes

- On a phone, choosing a tab whose message editor is full screen no longer leaves the "Thread tabs" sheet open on top of the editor.

## Maintenance review

Scope: the patch for `@gorhom/bottom-sheet`, in all three copies the package ships. A full-screen editor replaces the header that owns the tab sheet. When the owner left after its sheet was mounted and before the opening animation started, the library skipped its cleanup, so the sheet opened later with nothing left to close it. It now leaves at once. Every phone sheet uses this component, so any sheet whose screen changes in that moment gets the same fix. Sheets that are opening, open or closing behave as before. A new browser test runs the real library, because the other browser tests draw sheets as nothing; the library is now pre-bundled for those tests, so the first run on a clean checkout does not reload halfway. The patch itself landed on `main` ahead of the rest, because the live checkout installs a changed dependency patch only from there; a checkout that already has the patched package needs `npm install` twice. App only; no wire or stored data change. The feature inventory and README overview are unaffected.
