### Fixes

- Screen readers announce which thread is open in the sidebar.

## Maintenance review

Scope: the web sidebar rows, in both groupings. The open thread was marked as selected on a button, which screen readers ignore. The button that takes focus now marks it as the current page, as the sidebar's page rows do. Nothing changes visually; no wire, storage or upstream change. README overview and onboarding are unchanged.
