### Features

- On the standard themes, a folder's threads follow the same order as the threads under a starter wherever the sidebar sorts them: waiting for you, stopped, working, waiting on something else, then done. Lists you arranged by hand keep their order.

## Maintenance review

Maintenance review (2026-12-24): App only, one of the owner's eight sub-thread list extras. `useBuiltFolderSidebar` puts `threadNeedGroup` ahead of the chosen thread order when that order exists (the "newest" thread-order setting); with the stock setting the list has no order of its own and hand-placed threads are untouched, as before. Standard themes only, behind the same chrome check as the grouping under a starter. Top-level thread status words are unchanged, so a top-level Ready to review thread sorts with the stopped ones, above working. No test added: the comparator is the one the existing rows order case covers. Extended the "Threads nest under the thread that started them" inventory entry. Not checked in a browser at the time of writing. README overview and onboarding are unchanged.
