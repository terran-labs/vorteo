### Features

- On the standard themes, the threads a thread started are grouped by what they need, with questions for you first, working ones above finished ones, and every finished one behind a closed "Done" line.

### Fixes

- A thread another thread started no longer reads Ready to review when it finishes; it reads Done while its starter is there to read the result.

## Maintenance review

Maintenance review (2026-12-24): App only, at the owner's request after seeing 204 green rows under one orchestrator. `toFolderSidebarThreads` maps a started thread's finished-unread state to Done while its starter exists and is not archived, and gives each thread `ownerWait`: what waits for the owner in it and under it, from the Questions card's own index (`open-questions/owner-wait`), so the list and that card count alike. `byThreadNeed` (`folders-view/state/folder-status.ts`) orders a starter's threads by group then by when each entered its state. `finishedHelperFolds` takes the caller's minimum (one on the standard themes) and settles in one pass, so 200 threads under one starter cost one walk. The starter's count badge reads "N working" or the total; a folded row's question badge adds the threads under it, in the Pinned section's copy of the row too. Top-level sorted threads with something waiting come first; hand-placed threads and manual order are untouched. All of it is behind the theme's chrome: the docked Strata themes keep their status words, order and fold; only the line's words ("Done · N") changed for both. Top-level thread status is unchanged. One order case and two fold assertions added to the existing rows tests. Extended the "Threads nest under the thread that started them" inventory entry. Not checked in a browser at the time of writing. README overview and onboarding are unchanged.
