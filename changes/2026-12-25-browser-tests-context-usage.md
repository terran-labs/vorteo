### Maintenance

- Browser tests read context and account usage from the Context window card, and two upstream tests for removed behaviour no longer run.

## Maintenance review

Scope: browser tests and their routing. Retired, not deleted: hovering the old context meter, which the card replaced, and a forced usage refresh on every opening, which ran into the provider's rate limit. The routing file gives each reason. No app code changed. README overview and onboarding are unchanged.
