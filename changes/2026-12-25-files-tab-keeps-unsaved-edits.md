### Fixes

- Switching files in the Files tab no longer loses an edit that had not saved yet. The edit saves in the background, and one that cannot save because the file changed on disk is still there, with its notice, when you return to the file.

## Maintenance review

The Files tab mounted one preview per selected path, and unmounting it disposed the file handle before the editor's flush could write. `file-pane/open-files.ts` and `file-pane/previews.tsx` now keep every file with unsaved changes mounted in a hidden `RetainedPanel` until it saves or its panel unmounts. `panel-instance-attributes.ts` combines unsaved work from several mounts in one tab, so the tab stays marked and its close prompt holds every pending save, and the "Open with" registry follows the file on screen. A layout change that remounts the tab, such as narrowing the window to the compact layout, still drops a conflicted edit, as before. Tests run the real pane and editor over an in-memory disk for a plain switch and a switch during a conflict. Updated `docs/explorer-sidebar.md`. README overview and onboarding are unchanged.
