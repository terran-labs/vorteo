### Features

- On the standard themes, a thread that another thread started reads Stalled, with an amber broken ring, when it says it is working but nothing has come from it for 15 minutes. It sorts with the stopped threads and shows on its workspace's row.
- When such a thread fails and its starter has been told, it reads "Failed, reported" with a grey cross and moves below the working threads. It stays red until the Host says the starter was told, and while that starter cannot act, for example because it is out of usage. Hovering says what is known about the starter.
- Hovering a finished one shows the first sentence of what it reported.

### Known limitations

- "Reported" means the Host delivered the report into a turn of the starter, not that the starter read it or dealt with it. A starter whose turn then failed or was cut off can still count as told. Neither time has been tested through a real report from one thread to another.
- A starter that polls for results, or runs on another Host, is never shown as told, so those failures stay red.
- With Claude, a failure reported while the starter is writing its last reply can count as told one turn early.
- Stalled is a hint, not proof. A thread thinking for over 15 minutes can be marked by mistake. One that hangs while starting a turn or inside a tool call, or that has a server running in the background, is never marked.
- A turn picked up after a Host restart is never marked Stalled, and threads that stopped before the Host update have no summary. An older Host shows none of this.
- The By directory list keeps its earlier reading, so a stalled thread reads Working there and a reported failure reads Failed.
- When every failure in a workspace was reported, a terminal still working there is not shown on the workspace's row.
- On the first open after this update, the saved list of threads is empty until the Host answers. This happens once, and saved conversations are kept.

## Maintenance review

Maintenance review (2026-12-24): App only, reading the Host's `stopSeenByParentAt`, `stopHandledByParentAt`, `resultSummary` and `quietSince`, all optional, and the shared `starterUnableToAct` rule. Adds the states `stalled` and `failed_seen` to `utils/sidebar-agent-state.ts` with words in nine languages, marks in `StatusMark`, and places in the need groups; the hover key names them only where one is shown. A workspace's Working gives way to a stalled thread, and its Failed gives way once the starter of every failed thread in it was told, unless a finished terminal is there to look at. The row's title strength and spoken name follow the same state. A sync that returns only changes keeps the four facts of unchanged threads. The saved copy of the thread list keeps every fact except `quietSince`, which may be out of date by the time it is read; a thread that was quiet makes the next load fetch the full list, as an open approval does, and rows saved by an older app are fetched again once. Cases added to the existing state, mark, folder thread, sync and saved-copy tests. Updated the "One status language" and "Sub-thread list facts" inventory entries. Nobody has seen the two new marks on a screen at the time of writing. README overview and onboarding are unchanged. Rollback: revert this commit; an older app rejects saved rows that hold the new fields and fetches the full list again once.
