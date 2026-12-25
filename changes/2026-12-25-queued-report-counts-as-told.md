### Fixes

- A sub-thread's result that was saved in its starter's queue, because every account was at its limit, now counts as told when a turn takes it from the queue. It was never counted before.

### Known limitations

- Such a result that goes out only after a Host restart is still not counted as told.

## Maintenance review

Scope: delivery now settles the receipt of a report saved in the starter's queue when it is saved, and announces the turn that takes it later. The finish subscription recorded a report only when the receipt settled after that announcement, so it missed this order. It now records in either order (`stopNotice`). No field, feature flag or stored data changes. One finish subscription test covers the new order and fails without the fix. Not tested at a real account limit. The "Sub-thread list facts" entries in the inventory and the compatibility guide describe the rule. README overview and onboarding are unchanged. Rollback: revert this commit.
