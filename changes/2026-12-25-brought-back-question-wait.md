### Fixes

- A question you bring back from Postpone waits another 30 minutes before its reminder. The reminder could arrive within about a minute, while you were looking at the question, and that used up its only one.

### Known limitations

- A question you were already reminded of is not reminded again after you bring it back.
- A question that is on your list again when this is installed keeps its earlier time, because the time you brought it back was not saved.
- Bringing back a question that was asked before reminders were switched on makes it due a reminder too.

## Maintenance review

Scope: one optional question field, `broughtBackAt`, saved when the owner brings a postponed question back, and `reachedOwnerAt`, which now takes the latest of the times a question reached the owner. The field is separate from `reopenedAt`, because the app reads that one as a deleted answer and drops the answer it holds. Clients ignore the new field and an older daemon drops it, so there is no feature flag and no migration. The two existing question tests for Postpone and the reminder rule cover it. Not checked: a real notification on a device. The reminder entry in the inventory and the compatibility guide describe the new start of the wait. README overview and onboarding are unchanged. Rollback: revert this commit; the saved field is then ignored.
