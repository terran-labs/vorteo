### Fixes

- A managed worker starting without an open turn shows Idle in its details and status key, matching its quiet mark.
- The workspace hover card follows the mark on loading and project-icon rows.

## Maintenance review

The worker and workspace tooltip fixes keep the displayed status consistent with the row. Focused regressions cover the startup case, the loading override, and the project icon when a review task is pending. Factory roles continue using lifecycle labels. No daemon or protocol changes. README overview and onboarding are unchanged.
