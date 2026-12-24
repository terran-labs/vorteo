### Fixes

- After a usage reset or a new sign-in, an account no longer shows its old numbers when Claude refuses the next usage check. Other accounts keep their readings.

## Maintenance review

Claude's reader kept its own last good reading for refused checks and never dropped it, so a refusal right after a reset brought the old balances back for as long as Claude asked to wait. `ProviderUsageService.invalidate` now drops it through `forgetClaudeUsageReading` and keeps the wait, so no extra check is made. A check that began before the change cannot save its reading.

A reset now changes only the account that was reset; before, it dropped every account's reading and back-off. A limit stop asks for a new check and no longer counts as a change of account. Forgetting an account's kept reading also works while an earlier save is still pending or has failed; it was skipped then.

Until a check is accepted, the account that was reset shows no numbers. The inventory entry "Account reset credits" is updated. The README overview is unaffected.
