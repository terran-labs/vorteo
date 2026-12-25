### Maintenance

- Browser tests for archiving, restoring, helper threads and progress cards follow the Threads card and the current card texts.

## Maintenance review

Scope: browser test helpers and specs. Threads are chosen from their tab or the Threads card. The test that closes inactive tabs stays strict and fails until the app stops reopening the only thread. No app code changed. README overview and onboarding are unchanged.
