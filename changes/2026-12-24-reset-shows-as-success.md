### Fixes

- Spending a usage reset reads as a success, even when the provider refuses the next usage check. The account's numbers change everywhere at once, marked as updating until the new ones arrive, and the spent credit shows as spent.
- After Claude's full limit reset, waiting work on that account can start right away, Fable included. Threads the limit stopped skip the usual two-minute wait, also when the daemon restarts right after the reset.
- A credit for only some limits no longer releases threads that another limit stopped. They continue once a usage check shows room.
- The result of a reset says how many threads were waiting on the account and how many continue by themselves.
- Claude usage is checked every three minutes, one account at a time, so Claude should rarely refuse a check. A recent reading no longer counts as unknown because a later check was refused.

## Maintenance review

Before, confirming a reset forgot the account's reading and checked every account again seconds after the regular check. Claude refused those checks, so a reset that had worked showed "Retry result recovery" and the old numbers stayed for minutes.

`ProviderUsageService.refreshAfterReset` lays a mark (`reset-mark.ts`) over the account's last reading, tells connected apps through the capability-gated `provider.usage.changed`, and checks that one account. Only an accepted check that began after the reset, or a new limit stop, ends the mark. Marks are never written to the usage history. Claude's grant label decides whether a reset is a full one. The three-minute interval rests on two hosts' records from 22 to 24 December: about 30 accepted checks an hour for each sign-in, and no refusal among 40 checks made two or more minutes after an accepted one.

A finished reset now saves when it completed. `ResetCreditStore` reads the saved resets at startup, and one store serves the reset dialog, the quota gate and the resume pass. A hold that began before a known reset ends without the two-minute grace. One thread per account still starts every two minutes. A claim that reset nothing never counts, and a reset the provider had already honored counts from when it was prepared. Older daemons ignore the new field. The rule in `early-reset.ts` now gets the known reset for held threads, refused turns and returns to an account. A hold gets one early try, and one more when a reset is known since its stop.

A reset drops the reading Claude's own reader keeps for refused checks, without asking Claude again, and saves the account's last good reading as the reset left it. A sign-in change drops both. A limit stop drops only a saved reset, because the account is the same.

The daemon logs the seconds Claude asks it to wait, and the field names, never the values, of Claude's answer to a reset. Not yet known: whether a full reset clears the five-hour window, and whether the answer carries the new balances.

Limits: a second provider entry on the same sign-in keeps its old numbers until its own next accepted check. A new sign-in on an entry inherits the wait Claude asked of the previous one. Preparing a second reset on an account replaces its saved record, so a restart before that reset is made falls back to the ten-minute wait.

Tests cover a reset followed by a refused check, a check overtaken by a reset, a repeated confirmation, limits a credit does not name, the spread of checks, the wait after a refusal, and a reset still known after a restart. The inventory entry "Account reset credits", the presets, providers and protocol guides are updated. The README overview is unaffected.
