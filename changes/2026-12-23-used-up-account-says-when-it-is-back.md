### Improvements

- The short label of a used-up account says when it is back in the profile menu, instead of only "Out". In Quotas the row says it once, beside or below its lane.

## Maintenance review

Scope: `packages/app/src/provider-usage/multi-limit.ts` keeps the return moment and `multi-limit-badges.tsx` shows it. Where the text beside the badge already names the moment, the badge still says Out. The detail on hover keeps the minutes.

The existing model and strip tests cover it. The several-limits inventory entry is updated. README overview and onboarding are unchanged.
