### Tests

- The phone drawer test waits after the list is drawn.

## Maintenance review

Scope: one browser test. It waited inside `act`, which draws only when the wait ends, so a virtual list had no time to scroll. The product is unchanged. README overview and onboarding are unchanged.
