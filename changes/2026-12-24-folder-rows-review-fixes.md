### Fixes

- Expand all and Collapse all in the folder sidebar work on every folder again, also on those closed because you went to another workspace.
- Reloading the app keeps the sidebar's Focus when the open thread is outside it.
- Pressing a thread in the Pinned section no longer scrolls the list away from it.
- Unfolding a thread by hand no longer makes the list jump to a thread that was opened earlier.
- On a phone, the arrow that folds a workspace is as wide as a fingertip needs.

## Maintenance review

Scope: review fixes for the folder sidebar's reveal, folds and arrow. One `chooseFold` now serves the arrow, the menu, the rail, the Demo, Expand all and Collapse all. Interface only, no wire or stored-data change. The inventory's reveal and Space tap entries are updated. README overview and onboarding are unchanged.
