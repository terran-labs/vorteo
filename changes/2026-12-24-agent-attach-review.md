### Fixes

- Putting a detached thread back is allowed on a thread held after import, as detaching it is, and no longer replaces a notification the parent asked for itself or one already waiting for it.

## Maintenance review

Maintenance review (2026-12-24): Server only, from an independent review of the re-attach change before any install. `agent.attach.request` is classified for the import hold beside detach (the hold's classification test failed without it). The restored parent watch is skipped when the parent already holds any watch on the thread, including one holding an outcome, and is marked as already told that the thread is at rest. `removeParentOwned` stops a watch before deleting its records, so an outcome arriving meanwhile is not written back. An attach whose parent was archived while it ran is taken back and refused as `changed`. From the reviewer's second read: the restored watch is marked as told only when the thread is not loaded, an ended watch no longer saves an outcome that arrives late, and a refused late attach leaves a thread its parent's archive already swept as it is. No wire change. Covered by the existing lifecycle, finish-watch and hold-classification tests; no new test. Inventory unchanged. README overview and onboarding are unchanged.
