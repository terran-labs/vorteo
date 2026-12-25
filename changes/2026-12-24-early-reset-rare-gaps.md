### Fixes

- After a usage credit that leaves one model's limit alone, a thread on that model no longer returns to the account on the limit's old number.
- A Claude stop that did not say which limit it hit no longer delays the account's early recovery until the weekly reset. It counts for one hour, as it does on its own.

## Maintenance review

Two gaps from the independent review of the early reset rule. `modelRecoveredSince` ignored a model limit the reset did not touch instead of asking for a new measurement of it. `AccountQuotaGate` now keeps an end time for each remembered stop, and `clearStopsEndedEarly` asks only about those still standing. A repeated stop without a reset time keeps the longer wait an earlier one announced.

The existing quota gate cases are extended. The inventory entry "Account reset credits" states the rule. The README overview is unaffected.
