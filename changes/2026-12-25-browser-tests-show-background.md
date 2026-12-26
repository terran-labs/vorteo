### Maintenance

- Two sidebar tests no longer expect the Show background switch, which was removed on purpose.

## Maintenance review

Scope: the project filter and workspace rename browser tests. The menu list check drops the switch. The background work test drops the step that used it, still checks that background work stays out of the sidebar and opens directly before and after a reconnect, and now waits for an ordinary workspace first so an unloaded list cannot pass. No app code changed. README overview and onboarding are unchanged.
