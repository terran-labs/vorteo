### Fixes

- Reopening a workspace can reuse a recently released queue subscription and provider child lists that are kept current by the update feed. The app checks the current connection before reusing a subscription, so a quick reconnect still restores queue updates.

## Maintenance review

Updated queue behavior in the inventory. The client retains revision checks and retries failed child lists. A newly confirmed feed replaces lists requested before it was ready. Server storage and delivery rules are unchanged. The overview and onboarding are unchanged.
