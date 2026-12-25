### Fixes

- Adding an account no longer shows "CancelledError" after the account was created.

## Maintenance review

App only. After an account is created, the app asks the Host to check its providers and reads the list again. The Host also announces the change, and applying an announcement cancels a read under way and starts a newer one. The refresh reported that as a failure, or, when an older list was already shown, finished with the older list. `refreshAndApplyProvidersSnapshot` now waits for the newer read, at most five times in a row. Every caller gains this, including Check connection, which reads the list straight afterwards. A read the Host fails is still reported. Two tests in the existing file cover a replaced read, with and without an older list, and a failed one. No wire or stored-data change. The inventory's features and the README are unchanged.
