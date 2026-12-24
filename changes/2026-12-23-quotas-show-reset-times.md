### Fixes

- Quotas marks each reset with a line on the lane again, on every theme. On the Strata themes the closed row also says when each limit resets, on desktop and phone.

## Maintenance review

Scope: `packages/app/src/provider-usage/quota-account-list.tsx` gives the times a column of their own on the Strata themes, and a line below the lane where the list is narrow; every other theme still names only the nearest thing ahead. `runway-lane.tsx` draws the reset line again on every theme, also in the sidebar's small lanes. The Quotas window keeps its width: the wider usage panel that follows sets the room for the lanes. The one-time label helper is removed from `runway.ts`; the row takes the first label itself.

The reset events stay covered in `runway.test.ts`. The several-limits inventory entry is updated. README overview and onboarding are unchanged.
