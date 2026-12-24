### Interface

- No change in the app. The Quotas list test is as it was before this change.

## Maintenance review

Scope: `provider-usage/quota-account-list.browser.test.tsx`. Browser tests replace the drawing library with an empty stand-in, so a lane's reset pin is never in the page; the reset events stay covered in `runway.test.ts`. The cases this change had added for whole names and reset times are removed, because that layout now belongs to the Strata themes only. No behaviour, inventory entry or README text changes.
