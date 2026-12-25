### Fixes

- Screen readers announce the selected thread in the sidebar again.

## Maintenance review

Scope: the web sidebar rows. The selected state moved to the outer row when the rows gained a separate focusable button, so the button that takes focus no longer reported it. It does again, in both sidebar groupings. Nothing changes visually; no wire, storage or upstream change. README overview and onboarding are unchanged.
