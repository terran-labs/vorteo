### Fixes

- Background work that ended when a thread lost its runtime keeps the Lost label and uses the failed mark. It no longer suggests the owner needs to answer.

- Tapping a background row opens its details on touch screens. Delayed responses no longer restore stale work. Running commands take priority within the 50-row limit, and at most ten outcomes remain after closure.

## Maintenance review

Merged main and kept the optional background work capability alongside the Artifacts capability. The inventory and protocol guide describe replacement on full and summary snapshots and the limits of hosted recovery. Updated the queue test fixture for the Activity icon and kept the browser checks focused on what the owner can do. The README overview and onboarding are unchanged.
