### Fixes

- The fading loading placeholder in the sidebar can no longer be reached with Tab or read by a screen reader.

## Maintenance review

Scope: the sidebar loading reveal. The outgoing placeholder is inert and hidden from assistive technology while it fades. The existing unit test covers it. Nothing changes visually; no wire, storage or upstream change. README overview and onboarding are unchanged.
