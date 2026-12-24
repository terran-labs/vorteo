### Fixes

- Check web startup in a fresh Chromium page before committing a live promotion. A crash, empty page or stale bundle aborts the merge and restores the previous source. A dependency mismatch stops promotion before staging.

## Maintenance review

Updated the live development inventory and guide with browser prerequisites, recovery and emergency diagnosis. The check uses an anonymous loopback session. It does not verify signed-in workflows. Promoting a branch that is already live still succeeds and skips the check.
