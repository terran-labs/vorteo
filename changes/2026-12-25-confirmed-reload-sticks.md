### Fixes

- Confirming "Reload from disk?" now always reloads. A file change noticed during the reload no longer brings the conflict notice back.

## Maintenance review

`FileEditorModel.reload()` shared its read sequence with the watcher's reconcile, so an event during the read discarded the reload and conflicted with the buffer the user had just given up. Watcher events now wait for a reload in flight and are handled after it, so the editor still ends on the newest version. README overview and onboarding are unchanged.
