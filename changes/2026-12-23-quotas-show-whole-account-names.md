### Fixes

- On the Strata themes, Quotas shows every account name whole again, so two accounts of one provider can be told apart. Every other theme keeps one line per account.

## Maintenance review

Scope: `packages/app/src/provider-usage/quota-account-list.tsx` gives the name a wider column on the Strata themes, and a line of its own above the lane where the list is narrow. Every other theme keeps its columns. The Quotas window keeps its width.

No test measures the names: the layout is a matter of theme, not of risk. The several-limits inventory entry is updated. README overview and onboarding are unchanged.
