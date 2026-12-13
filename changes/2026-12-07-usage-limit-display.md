### Improvements

- The active usage-limit card above the message box names the account, shows when the thread will resume and offers the available recovery actions. The queue header says Held while waiting for quota.
- Thread history groups repeated stops and their attempted continuations into an expandable line. Older hosts with account switching keep a recovery action on that line when they cannot show the active card.

## Maintenance review

Updated the automatic-resume and quota-stop entries in the customizations inventory, the quota guide and the README. A group stays open when an older page adds stops. The old account-switch action remains available on hosts without quota resumption. The changes affect client presentation and use existing daemon capabilities.
