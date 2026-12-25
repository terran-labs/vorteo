### Maintenance

- Browser tests that sign in to accounts or manage a Host run against a daemon that acts as the owner's Host.

## Maintenance review

Scope: browser test helpers and two specs. Account sign-in and Host settings are offered only on a Host the owner controls, so the isolated test daemons now identify as one. No app code changed. README overview and onboarding are unchanged.
