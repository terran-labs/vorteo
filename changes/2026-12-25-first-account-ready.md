### Fixes

- On a new install, the first thread starts on the first account that is ready. It used to pick the first account in the list even if that one was signed out or not installed, and then showed no account selected.

## Maintenance review

Scope: App only. The draft ignores an account that is not ready, but the first-account start picked from every enabled account and recorded its choice as made. It now passes over accounts that failed their check, in the owner's order, and waits while the first remaining one is still being checked. A model chosen elsewhere during that wait is kept, instead of being replaced by a default profile. The rule that a pay-per-use gateway is used only when nothing else can launch now counts only accounts that are ready or being checked. No protocol, daemon or stored-data change. README overview and onboarding are unaffected.
