### Fixes

- The amber number on a thread's Questions card counts only questions that wait for you. A question another thread still reviews keeps its "Under review by" label and no longer counts.

## Maintenance review

Scope: the header summary in `packages/app/src/open-questions/card.tsx`. The card still opens and folds with questions under review, as before. An empty count no longer means that every question is answered, so the mark for that asks the questions themselves. One browser case covers the count.

The inventory already describes questions under a parent's review as quiet. README overview and onboarding are unchanged.
