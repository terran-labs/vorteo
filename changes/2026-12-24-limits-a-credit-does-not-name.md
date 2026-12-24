### Fixes

- After a usage credit that resets only some limits, a thread stopped by another limit no longer starts on that limit's old number. It continues once a check after the reset shows room.
- A finished reset is reported as finished even when its saved record cannot be read back right away.
- Repeated session stops on a Claude account no longer hide an earlier weekly stop from the check for early resets.

## Maintenance review

Until a check is accepted, the reading that stands in after a reset carries the reset's time, also for limits the credit left alone. The rule in `early-reset.ts` took such an old number as proof of room. It now counts only the windows the reset cleared (`measuredWindows`), for held threads, refused turns and returns to an account. A full reset clears every window, so nothing changes there. A credit for one model family alone releases that family's threads at the first accepted check, because the weekly limit they also depend on has not been measured.

`AccountQuotaGate` keeps one stop per window and model family instead of the last eight.

Limits that remain. The numbers a reset leaves stand in for at most 30 minutes; if Claude refuses checks for longer, the account shows an error and no plan. An account without a good reading in the 30 minutes before its reset shows an error until a check is accepted. A reset confirmed only on a retry, after its first answer was lost, drops the old numbers and is not shown as updating. A new limit stop ends the stand-in for the whole account, not only for the refused limit; this delays work and never starts it early.

The existing cases in the agent manager and quota gate tests are extended. The inventory entry "Account reset credits" is updated. The README overview is unaffected.
