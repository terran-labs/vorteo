### Features

- The sidebar line that holds a thread's finished threads has an archive button that archives them all after a confirmation.

## Maintenance review

Maintenance review (2026-12-23): App only. `FinishedThreadsLine` (`folders-view/list/finished-threads-line.tsx`) gains an archive button beside its show/hide control: after a confirmation it sends the existing archive for each finished thread with `refuseIfBusy`, so one that started working since is kept, and a toast says how many stayed. There is no Undo for the bulk action; the confirmation stands in for it. The line is indented past the tree line so its arrow sits under the thread marks. Extended the "Threads nest under the thread that started them" inventory entry. No new test: the archive call and its refusal are covered by the existing archive tests. README overview and onboarding are unchanged.
